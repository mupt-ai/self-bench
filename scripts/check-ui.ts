import ts from "typescript";

// Only literal labels: dynamic content, instructional sentences and identifiers need context.
const minor = /^(a|an|and|as|at|but|by|for|from|in|into|of|on|or|the|to|via|with)$/;
function check(file: ts.SourceFile, node: ts.Node) {
  function report(message: string) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    console.error(`${file.fileName}:${line + 1}: ${message}`);
    process.exitCode = 1;
  }
  if (ts.isJsxElement(node)) {
    const tag = node.openingElement.tagName.getText(file);
    if (/^(h[1-6]|button|Button|label|legend|th|option)$/.test(tag)) {
      const [child] = node.children;
      if (child && node.children.length === 1 && ts.isJsxText(child)) {
        const label = child.text.trim();
        const words = label.split(/\s+/);
        if (
          /^[A-Za-z ]+$/.test(label) &&
          words.some(
            (word, i) =>
              /^[a-z]+$/.test(word) && !(i > 0 && i < words.length - 1 && minor.test(word)),
          )
        )
          report(`Use Title Case: ${label}`);
      }
      if (
        tag.startsWith("h") &&
        node.children.some(
          (c) => ts.isJsxSelfClosingElement(c) && c.tagName.getText(file) === "InfoTooltip",
        )
      )
        report("Place InfoTooltip beside the heading.");
    }
  }
  if (
    ts.isJsxAttribute(node) &&
    node.name.getText(file) === "className" &&
    node.initializer &&
    ts.isStringLiteral(node.initializer) &&
    /(?:^|\s)capitalize(?:\s|$)/.test(node.initializer.text)
  )
    report("Author casing instead of CSS capitalize.");
  ts.forEachChild(node, (c) => check(file, c));
}
for (const path of new Bun.Glob("frontend/{app,shared,site}/**/*.tsx").scanSync(".")) {
  if (path.endsWith(".test.tsx")) continue;
  const file = ts.createSourceFile(path, await Bun.file(path).text(), ts.ScriptTarget.Latest);
  check(file, file);
}
