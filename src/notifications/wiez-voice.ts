export function wiezGreeting(
  name?: string | null,
  mark: '👋' | '🎉' = '👋',
): string {
  const clean = typeof name === 'string' ? name.trim() : '';
  return clean ? `Aru ${clean} ${mark}` : `Aru ${mark}`;
}

export function quotedTitle(title?: string | null): string | null {
  const clean = typeof title === 'string' ? title.trim() : '';
  return clean ? `“${clean}”` : null;
}
