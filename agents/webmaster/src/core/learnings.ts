import {
  agentPaths,
  appendLearning,
  effectiveLearnings,
  flushLearnings,
  type AgentPaths,
  type FlushResult,
  type Learning,
  type LearningsOptions,
  type NewLearning,
} from '@ai-tools/agent-kit';

export const WEBMASTER_AGENT = 'webmaster';
export const WEBMASTER_STATE_DIR_ENV = 'AI_TOOLS_WEBMASTER_STATE_DIR';

export interface LearningsStoreOptions extends LearningsOptions {
  agent?: string;
}

export class LearningsStore {
  private readonly agent: string;
  private readonly opts: LearningsOptions;

  constructor(opts: LearningsStoreOptions = {}) {
    this.agent = opts.agent ?? WEBMASTER_AGENT;
    const env = opts.env ?? process.env;
    const stateDir =
      opts.stateDir ??
      (env[WEBMASTER_STATE_DIR_ENV] !== undefined && env[WEBMASTER_STATE_DIR_ENV] !== ''
        ? env[WEBMASTER_STATE_DIR_ENV]
        : undefined);
    this.opts = {
      ...opts,
      ...(stateDir !== undefined ? { stateDir } : {}),
    };
  }

  paths(): AgentPaths {
    return agentPaths(this.agent, this.opts);
  }

  list(filter?: { site?: string }): Learning[] {
    const all = effectiveLearnings(this.agent, this.opts);
    if (filter?.site === undefined) return all;
    return all.filter((entry) => entry.site === filter.site);
  }

  add(entry: NewLearning): Learning {
    return appendLearning(this.agent, entry, this.opts);
  }

  flush(): FlushResult {
    return flushLearnings(this.agent, this.opts);
  }
}
