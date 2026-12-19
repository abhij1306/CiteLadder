import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vite-plus/test';
import { pageScript, type PageChunk } from './inline-page';

const library: PageChunk = {
  fileName: 'libraries-a1.js',
  code: 'const greeting = (name) => "hello " + name;\nlet calls = 0;\nfunction count() { calls += 1; return calls; }\nexport { greeting as g, count as c };\n',
  isEntry: false,
  imports: [],
  dynamicImports: [],
  moduleIds: ['/repo/node_modules/greeter/index.js'],
};

const entry: PageChunk = {
  fileName: 'analytics.js',
  code: 'import { g as greeting, c as count } from "./libraries-a1.js";\nresult.text = greeting("page");\nresult.calls = [count(), count()];\n',
  isEntry: true,
  imports: ['libraries-a1.js'],
  dynamicImports: [],
  moduleIds: ['/repo/packages/mcp-app/src/main.tsx'],
};

describe('pageScript', () => {
  it('links the minified library chunk into the readable entry as one script', () => {
    const script = pageScript([entry, library]);
    const result = { text: '', calls: [0] };
    runInNewContext(script, { result });
    expect(result).toEqual({ text: 'hello page', calls: [1, 2] });
    expect(script).toContain('result.text = greeting("page");');
    expect(script).not.toContain('const greeting = (name)');
  });

  it('refuses a library chunk that carries app modules', () => {
    const mixed = { ...library, moduleIds: ['/repo/components/ui/button.tsx'] };
    expect(() => pageScript([entry, mixed])).toThrow(
      'Library chunk holds app modules: /repo/components/ui/button.tsx',
    );
  });
});
