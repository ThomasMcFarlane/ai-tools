import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  type Document,
  type Node,
  type Pair,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';

export interface ParsedWorkflow {
  filePath: string;
  relativePath: string;
  raw: string;
  doc: Document;
  data: unknown;
  lineCounter: LineCounter;
  parseErrors: string[];
}

export function listWorkflowFiles(repoPath: string): string[] {
  const workflowsDir = join(repoPath, '.github', 'workflows');
  if (!existsSync(workflowsDir)) {
    return [];
  }
  const stat = statSync(workflowsDir);
  if (!stat.isDirectory()) {
    return [];
  }
  return readdirSync(workflowsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ya?ml)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(workflowsDir, name));
}

export function parseWorkflowFile(repoPath: string, filePath: string): ParsedWorkflow {
  const relativePath = relative(repoPath, filePath).replace(/\\/g, '/');
  const raw = readFileSync(filePath, 'utf8');
  const lineCounter = new LineCounter();
  const doc = parseDocument(raw, { lineCounter, strict: true, uniqueKeys: true });
  const parseErrors = doc.errors.map((err) => err.message);
  let data: unknown = null;
  if (parseErrors.length === 0) {
    try {
      data = doc.toJS();
    } catch (error) {
      parseErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    filePath,
    relativePath,
    raw,
    doc,
    data,
    lineCounter,
    parseErrors,
  };
}

export function getNodeLine(node: unknown, lineCounter: LineCounter): number | undefined {
  if (!isNode(node) || node.range === null || node.range === undefined) {
    return undefined;
  }
  const pos = lineCounter.linePos(node.range[0]);
  return pos.line > 0 ? pos.line : undefined;
}

export function getPairLine(pair: Pair | undefined, lineCounter: LineCounter): number | undefined {
  if (pair === undefined) {
    return undefined;
  }
  return getNodeLine(pair.key, lineCounter) ?? getNodeLine(pair.value, lineCounter);
}

export function findMapPair(map: YAMLMap | null | undefined, key: string): Pair | undefined {
  if (map === null || map === undefined) {
    return undefined;
  }
  for (const item of map.items) {
    if (isPair(item) && isScalar(item.key) && String(item.key.value) === key) {
      return item;
    }
  }
  return undefined;
}

export function getMapNode(node: unknown): YAMLMap | undefined {
  return isMap(node) ? node : undefined;
}

export function getSeqNode(node: unknown): YAMLSeq | undefined {
  return isSeq(node) ? node : undefined;
}

export function getNodeAtPath(
  root: Node | null,
  path: readonly (string | number)[],
): Node | undefined {
  let current: unknown = root;
  for (const segment of path) {
    if (typeof segment === 'string') {
      const map = getMapNode(current);
      if (map === undefined) return undefined;
      const pair = findMapPair(map, segment);
      if (pair === undefined) return undefined;
      current = pair.value;
    } else {
      const seq = getSeqNode(current);
      if (seq === undefined) return undefined;
      current = seq.items[segment];
    }
  }
  return isNode(current) ? current : undefined;
}
