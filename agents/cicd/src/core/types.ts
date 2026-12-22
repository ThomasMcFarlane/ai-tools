export const AGENT_NAME = 'cicd';

export class CicdError extends Error {
  readonly exitCode: 1 | 2;

  constructor(message: string, exitCode: 1 | 2 = 2) {
    super(message);
    this.name = 'CicdError';
    this.exitCode = exitCode;
  }
}
