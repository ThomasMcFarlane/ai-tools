import {
  appendLearning,
  effectiveLearnings,
  type Learning,
  type LearningsOptions,
  type NewLearning,
} from '@ai-tools/agent-kit';
import { AGENT_NAME } from './types.js';

export interface SecurityLearningsOptions {
  stateDir?: string;
  memoryDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export class LearningsStore {
  private readonly opts: SecurityLearningsOptions;

  constructor(opts: SecurityLearningsOptions = {}) {
    this.opts = opts;
  }

  private toAgentKitOptions(): LearningsOptions {
    const env = this.opts.env ?? process.env;
    const envStateDir =
      env.AI_TOOLS_SECURITY_STATE_DIR !== undefined && env.AI_TOOLS_SECURITY_STATE_DIR !== ''
        ? env.AI_TOOLS_SECURITY_STATE_DIR
        : undefined;
    return {
      env,
      now: this.opts.now,
      stateDir: this.opts.stateDir ?? envStateDir,
      memoryDir: this.opts.memoryDir,
    };
  }

  list(site?: string): Learning[] {
    const all = effectiveLearnings(AGENT_NAME, this.toAgentKitOptions());
    if (site === undefined) return all;
    return all.filter((entry) => entry.site === site);
  }

  add(entry: NewLearning): Learning {
    return appendLearning(AGENT_NAME, entry, this.toAgentKitOptions());
  }
}
