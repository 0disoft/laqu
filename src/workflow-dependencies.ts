interface StepDependencies {
  readonly id?: string;
  readonly dependsOn?: readonly string[];
}

export interface WorkflowDependencies {
  readonly prerequisites: readonly (readonly number[])[];
  readonly dependents: readonly (readonly number[])[];
}

export function prepareDependencies(
  steps: readonly StepDependencies[],
): WorkflowDependencies | undefined {
  const ids = new Map<string, number>();
  for (const [index, { id }] of steps.entries()) {
    if (id === undefined) continue;
    if (typeof id !== "string" || id.trim() === "")
      throw new TypeError("workflow step id must be a non-blank string");
    if (ids.has(id)) throw new TypeError(`duplicate workflow step id ${JSON.stringify(id)}`);
    ids.set(id, index);
  }

  let hasDependencies = false;
  const prerequisites = steps.map(({ dependsOn }) => {
    if (dependsOn === undefined) return [];
    if (!Array.isArray(dependsOn))
      throw new TypeError("workflow dependsOn must be an array of IDs");
    const seen = new Set<number>();
    for (const id of dependsOn as readonly unknown[]) {
      if (typeof id !== "string" || id.trim() === "")
        throw new TypeError("workflow dependency id must be a non-blank string");
      const index = ids.get(id);
      if (index === undefined)
        throw new TypeError(`unknown workflow dependency ${JSON.stringify(id)}`);
      if (seen.has(index))
        throw new TypeError(`duplicate workflow dependency ${JSON.stringify(id)}`);
      seen.add(index);
    }
    hasDependencies ||= seen.size > 0;
    return [...seen];
  });
  if (!hasDependencies) return undefined;

  const dependents = steps.map((): number[] => []);
  const remaining = prerequisites.map((dependencies) => dependencies.length);
  const ready: number[] = [];
  for (const [index, dependencies] of prerequisites.entries()) {
    if (dependencies.length === 0) ready.push(index);
    for (const dependency of dependencies) dependents[dependency]!.push(index);
  }
  // Visit the graph iteratively so even long chains are validated before starting work.
  for (let cursor = 0; cursor < ready.length; cursor++) {
    for (const index of dependents[ready[cursor]!]!) {
      if (--remaining[index]! === 0) ready.push(index);
    }
  }
  if (ready.length !== steps.length) throw new TypeError("workflow dependencies contain a cycle");
  return { prerequisites, dependents };
}

export class WorkflowReadySteps {
  readonly #remaining: number[];
  // A min-heap of ready definition indices. Roots arrive already sorted.
  readonly #ready: number[] = [];

  constructor(private readonly dependencies: WorkflowDependencies) {
    this.#remaining = dependencies.prerequisites.map((prerequisites, index) => {
      if (prerequisites.length === 0) this.#ready.push(index);
      return prerequisites.length;
    });
  }

  take(): number | undefined {
    const first = this.#ready[0];
    const last = this.#ready.pop();
    if (last === undefined || this.#ready.length === 0) return first;

    let index = 0;
    for (let child = 1; child < this.#ready.length; child = index * 2 + 1) {
      const right = child + 1;
      if (right < this.#ready.length && this.#ready[right]! < this.#ready[child]!) child = right;
      if (last <= this.#ready[child]!) break;
      this.#ready[index] = this.#ready[child]!;
      index = child;
    }
    this.#ready[index] = last;
    return first;
  }

  release(settled: number, onReady?: (index: number) => void): void {
    for (const dependent of this.dependencies.dependents[settled]!) {
      if (--this.#remaining[dependent]! !== 0) continue;
      onReady?.(dependent);
      let index = this.#ready.length;
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (this.#ready[parent]! <= dependent) break;
        this.#ready[index] = this.#ready[parent]!;
        index = parent;
      }
      this.#ready[index] = dependent;
    }
  }
}
