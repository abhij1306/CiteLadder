export function holdsMoreValuesThan(value: unknown, max: number): boolean {
  let count = 0;
  const containers = [value];
  for (let next = containers.pop(); next !== undefined; next = containers.pop()) {
    if (typeof next !== 'object' || next === null) continue;
    const held: unknown[] = Array.isArray(next) ? next : Object.values(next);
    count += held.length;
    if (count > max) return true;
    for (const item of held) if (typeof item === 'object' && item !== null) containers.push(item);
  }
  return false;
}
