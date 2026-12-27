import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { stateDir } from './store.js';

export interface GitFacts {
  toplevel(cwd: string): Promise<string | null>;
  branch(root: string): Promise<string | null>;
  head(root: string): Promise<string | null>;
  dirty(root: string): Promise<boolean>;
  originUrl(root: string): Promise<string | null>;
  rootCommit(root: string): Promise<string | null>;
  hasCommit(root: string, sha: string): Promise<boolean>;
  changedFiles(root: string, from: string, to: string): Promise<string[]>;
  trackedFiles(root: string): Promise<string[]>;
}

export interface Deps {
  now(): Date;
  git: GitFacts;
  stateRoot(): string;
  newId(prefix: 's' | 'q'): string;
  fileExists(absPath: string): Promise<boolean>;
  readText(source: string): Promise<string>;
  writeText(absPath: string, text: string): Promise<void>;
  print(text: string): void;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  return env;
}

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

function lines(output: string | null, separator = '\n'): string[] {
  return output === null ? [] : output.split(separator).filter((l) => l.length > 0);
}

export function realGit(): GitFacts {
  const head = async (root: string): Promise<string | null> => {
    const out = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    const sha = out?.trim() ?? '';
    return sha.length > 0 ? sha : null;
  };
  return {
    async toplevel(cwd) {
      const out = await git(cwd, ['rev-parse', '--show-toplevel']);
      const top = out?.trim() ?? '';
      return top.length > 0 ? top : null;
    },
    async branch(root) {
      if ((await head(root)) === null) {
        return null;
      }
      const out = await git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
      const name = out?.trim() ?? '';
      return name.length > 0 ? name : null;
    },
    head,
    async dirty(root) {
      const out = await git(root, ['status', '--porcelain']);
      return out !== null && out.trim().length > 0;
    },
    async originUrl(root) {
      const out = await git(root, ['remote', 'get-url', 'origin']);
      const url = out?.trim() ?? '';
      return url.length > 0 ? url : null;
    },
    async rootCommit(root) {
      const first = lines(await git(root, ['rev-list', '--max-parents=0', 'HEAD'])).sort()[0];
      return first ?? null;
    },
    async hasCommit(root, sha) {
      return (await git(root, ['cat-file', '-e', `${sha}^{commit}`])) !== null;
    },
    async changedFiles(root, from, to) {
      return lines(await git(root, ['diff', '--name-only', '--no-renames', '-z', from, to]), '\0');
    },
    async trackedFiles(root) {
      if ((await head(root)) === null) {
        return [];
      }
      return lines(await git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']), '\0');
    },
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function defaultDeps(): Deps {
  return {
    now: () => new Date(),
    git: realGit(),
    stateRoot: stateDir,
    newId(prefix) {
      let id = '';
      for (let i = 0; i < 8; i += 1) {
        id += randomInt(36).toString(36);
      }
      return `${prefix}${id}`;
    },
    async fileExists(absPath) {
      try {
        await access(absPath);
        return true;
      } catch {
        return false;
      }
    },
    readText: (source) => (source === '-' ? readStdin() : readFile(source, 'utf8')),
    async writeText(absPath, text) {
      const parent = dirname(absPath);
      await mkdir(parent, { recursive: true });
      const realParent = await realpath(parent);
      const targetPath = join(realParent, basename(absPath));
      let mode: number | undefined;
      try {
        const st = await lstat(targetPath);
        if (!st.isFile() && !st.isSymbolicLink()) {
          throw new Error(`Refusing to overwrite non-regular file: ${targetPath}`);
        }
        if (st.isFile()) {
          mode = st.mode & 0o777;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      const tmpPath = join(
        realParent,
        `.${basename(absPath)}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        await writeFile(
          tmpPath,
          text,
          mode === undefined
            ? { encoding: 'utf8', flag: 'wx' }
            : { encoding: 'utf8', flag: 'wx', mode },
        );
        if (mode !== undefined) {
          await chmod(tmpPath, mode);
        }
        await rename(tmpPath, targetPath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    },
    print: (text) => {
      process.stdout.write(`${text}\n`);
    },
  };
}
