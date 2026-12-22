import {
  appendLearning,
  effectiveLearnings,
  parseExpiry,
  readLearnings,
  type Learning,
  type LearningKind,
  type LearningsOptions,
  type NewLearning,
} from '@ai-tools/agent-kit';
import { AGENT_NAME } from '../version.js';

export interface LearningsStoreOptions extends LearningsOptions {
  agent?: string;
}

export function resolveDesignToolsLearningsOptions(
  opts: LearningsStoreOptions = {},
): LearningsOptions {
  const env = opts.env ?? process.env;
  const explicitStateDir =
    opts.stateDir !== undefined && opts.stateDir !== ''
      ? opts.stateDir
      : env.AI_TOOLS_DESIGN_TOOLS_STATE_DIR !== undefined &&
          env.AI_TOOLS_DESIGN_TOOLS_STATE_DIR !== ''
        ? env.AI_TOOLS_DESIGN_TOOLS_STATE_DIR
        : undefined;

  return {
    ...opts,
    ...(explicitStateDir !== undefined ? { stateDir: explicitStateDir } : {}),
  };
}

export class LearningsStore {
  readonly agent: string;
  private readonly opts: LearningsOptions;

  constructor(opts: LearningsStoreOptions = {}) {
    this.agent = opts.agent ?? AGENT_NAME;
    this.opts = resolveDesignToolsLearningsOptions(opts);
  }

  list(options: { includeExpired?: boolean } = {}): Learning[] {
    if (options.includeExpired === true) {
      return readLearnings(this.agent, this.opts);
    }
    return effectiveLearnings(this.agent, this.opts);
  }

  add(entry: NewLearning): Learning {
    return appendLearning(this.agent, entry, this.opts);
  }

  addWithRelativeExpiry(
    entry: Omit<NewLearning, 'expires'> & { expiresIn?: string | null },
  ): Learning {
    const now = (this.opts.now ?? (() => new Date()))();
    const expires =
      entry.expiresIn !== undefined && entry.expiresIn !== null && entry.expiresIn !== ''
        ? parseExpiry(entry.expiresIn, now)
        : null;
    return this.add({
      kind: entry.kind,
      site: entry.site ?? null,
      key: entry.key,
      value: entry.value,
      evidence: entry.evidence ?? null,
      expires,
    });
  }
}

export type { Learning, LearningKind, NewLearning };
