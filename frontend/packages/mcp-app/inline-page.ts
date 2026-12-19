import { minifySync, parseSync } from 'vite-plus';

export type PageChunk = Readonly<{
  fileName: string;
  code: string;
  isEntry: boolean;
  imports: readonly string[];
  dynamicImports: readonly string[];
  moduleIds: readonly string[];
}>;

const LIBRARY_MODULE = /\/node_modules\/|^\0rolldown\//u;

type Binding = Readonly<{ name?: string; value?: unknown }>;

function bindingName(binding: Binding) {
  const name = binding.name ?? binding.value;
  if (typeof name !== 'string') throw new Error('Unnamed chunk binding');
  return name;
}

function chunkScope(fileName: string, order: readonly string[]) {
  const index = order.indexOf(fileName);
  if (index < 0) throw new Error(`Unknown chunk import: ${fileName}`);
  return `__mcpChunk${index}`;
}

function linkChunk(chunk: PageChunk, order: readonly string[]) {
  const { program } = parseSync(chunk.fileName, chunk.code, { sourceType: 'module' });
  const bindings: string[] = [];
  const exported: string[] = [];
  const cuts: { start: number; end: number }[] = [];
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      const pairs = node.specifiers.map((specifier) => {
        if (specifier.type !== 'ImportSpecifier')
          throw new Error(`Unsupported import in ${chunk.fileName}`);
        return `${bindingName(specifier.imported)}: ${specifier.local.name}`;
      });
      const scope = chunkScope(node.source.value.replace(/^\.\//u, ''), order);
      if (pairs.length) bindings.push(`const { ${pairs.join(', ')} } = ${scope};`);
      cuts.push(node);
    } else if (node.type === 'ExportNamedDeclaration' && !node.source && !node.declaration) {
      for (const specifier of node.specifiers)
        exported.push(
          `${JSON.stringify(bindingName(specifier.exported))}: ${bindingName(specifier.local)}`,
        );
      cuts.push(node);
    } else if (node.type.startsWith('Export')) {
      throw new Error(`Unsupported export in ${chunk.fileName}`);
    }
  }
  let body = '';
  let from = 0;
  for (const { start, end } of cuts) {
    body += chunk.code.slice(from, start);
    from = end;
  }
  body += chunk.code.slice(from);
  return { bindings: bindings.join('\n'), body, exported: exported.join(', ') };
}

function loadOrder(chunks: readonly PageChunk[]) {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const order: string[] = [];
  const visit = (name: string) => {
    if (order.includes(name)) return;
    for (const dependency of byName.get(name)?.imports ?? []) visit(dependency);
    order.push(name);
  };
  const entry = chunks.find((chunk) => chunk.isEntry);
  if (!entry) throw new Error('Missing analytics entry');
  visit(entry.fileName);
  return order.map((name) => byName.get(name) ?? entry);
}

export function pageScript(chunks: readonly PageChunk[]) {
  const ordered = loadOrder(chunks);
  const order = ordered.map((chunk) => chunk.fileName);
  return ordered
    .map((chunk) => {
      if (chunk.dynamicImports.length) throw new Error(`Dynamic import in ${chunk.fileName}`);
      if (chunk.isEntry) {
        const linked = linkChunk(chunk, order);
        return `${linked.bindings}\n${linked.body}`;
      }
      const ours = chunk.moduleIds.filter((id) => !LIBRARY_MODULE.test(id));
      if (ours.length) throw new Error(`Library chunk holds app modules: ${ours.join(', ')}`);
      const minified = minifySync(chunk.fileName, chunk.code, {
        module: true,
        compress: true,
        mangle: { toplevel: true },
      }).code;
      const linked = linkChunk({ ...chunk, code: minified }, order);
      return `const ${chunkScope(chunk.fileName, order)}=(()=>{${linked.bindings}${linked.body}return{${linked.exported}}})();`;
    })
    .join('\n');
}
