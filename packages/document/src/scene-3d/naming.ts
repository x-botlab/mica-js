export const SCENE_NAME_MAX_LENGTH = 64;

/** Describes why an instance name is unusable, or returns undefined when it is valid. */
export function sceneNameProblem(name: string): string | undefined {
  if (name.length === 0) return 'must not be empty';
  if (name.length > SCENE_NAME_MAX_LENGTH)
    return `must be at most ${SCENE_NAME_MAX_LENGTH} characters`;
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return 'must not contain control characters';
  }
  return undefined;
}

/** Appends a numeric suffix until the name is free within `taken`. */
export function uniqueSceneName(taken: ReadonlySet<string>, base: string): string {
  const trimmed = base.trim();
  if (!taken.has(trimmed)) return trimmed;
  for (let index = 2; ; index++) {
    const suffix = ` ${index}`;
    const candidate = `${trimmed.slice(0, SCENE_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
