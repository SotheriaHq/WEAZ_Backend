const GENERATED_UNIQUES = new Set([
  'username', 'User_username_key',
  'industriNumber', 'Brand_industriNumber_key',
]);

function isGeneratedIdentifierConflict(error: unknown): boolean {
  const candidate = error as { code?: string; meta?: { target?: unknown } } | null;
  if (candidate?.code !== 'P2002') return false;
  const target = candidate.meta?.target;
  const name = Array.isArray(target) && target.length === 1 ? target[0] : target;
  return typeof name === 'string' && GENERATED_UNIQUES.has(name);
}

export async function retrySignupGeneratedIdentifier<T>(attempt: () => Promise<T>): Promise<T> {
  for (let index = 0; ; index++) {
    try {
      return await attempt();
    } catch (error) {
      if (index >= 2 || !isGeneratedIdentifierConflict(error)) throw error;
    }
  }
}
