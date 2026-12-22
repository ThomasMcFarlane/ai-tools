import {
  appendLearning,
  effectiveLearnings,
  parseExpiry,
  type Learning,
  type LearningKind,
  type LearningsOptions,
  type NewLearning,
} from '@ai-tools/agent-kit';
import { AGENT_NAME } from './types.js';

export const CICD_STATE_DIR_ENV = 'AI_TOOLS_CICD_STATE_DIR';

export interface LearningsStoreOptions {
  stateDir?: string;
  memoryDir?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => Date;
}

export class LearningsStore {
  private readonly opts: LearningsStoreOptions;

  constructor(opts: LearningsStoreOptions = {}) {
    this.opts = opts;
  }

  private resolveOptions(): LearningsOptions {
    const env = this.opts.env ?? process.env;
    const stateDir =
      this.opts.stateDir ??
      (env[CICD_STATE_DIR_ENV] !== undefined && env[CICD_STATE_DIR_ENV] !== ''
        ? env[CICD_STATE_DIR_ENV]
        : undefined);
    return {
      env,
      ...(stateDir !== undefined ? { stateDir } : {}),
      ...(this.opts.memoryDir !== undefined ? { memoryDir: this.opts.memoryDir } : {}),
      ...(this.opts.home !== undefined ? { home: this.opts.home } : {}),
      ...(this.opts.now !== undefined ? { now: this.opts.now } : {}),
    };
  }

  list(filter?: { kind?: LearningKind; site?: string }): Learning[] {
    const entries = effectiveLearnings(AGENT_NAME, this.resolveOptions());
    return entries.filter((entry) => {
      if (filter?.kind !== undefined && entry.kind !== filter.kind) {
        return false;
      }
      if (filter?.site !== undefined && entry.site !== filter.site) {
        return false;
      }
      return true;
    });
  }

  add(entry: NewLearning): Learning {
    const now = (this.opts.now ?? (() => new Date()))();
    const expires =
      entry.expires !== undefined && entry.expires !== null
        ? parseExpiry(entry.expires, now)
        : null;
    return appendLearning(
      AGENT_NAME,
      {
        ...entry,
        expires,
      },
      this.resolveOptions(),
    );
  }
}
