import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { withResultSchema } from "@/lib/mcpTasks";
import { SimpleMarkdown } from "../SimpleMarkdown";

afterEach(cleanup);

function codeBlocks(content: string): string[] {
  const { container } = render(<SimpleMarkdown content={content} />);
  return Array.from(container.querySelectorAll("pre")).map((pre) => pre.textContent ?? "");
}

describe("SimpleMarkdown fences", () => {
  it("renders the result-schema prompt without hanging", { timeout: 2000 }, () => {
    const content = withResultSchema("Do X", { type: "object" });
    const { container } = render(<SimpleMarkdown content={content} />);
    const pres = container.querySelectorAll("pre");
    expect(pres).toHaveLength(1);
    expect(pres[0].textContent).toBe('{"type":"object"}');
    expect(container.textContent).toContain("Do X");
  });

  it("accepts a trailing space after the backticks and language", { timeout: 2000 }, () => {
    expect(codeBlocks("```json \n{}\n```")).toEqual(["{}"]);
  });

  it("accepts a language with symbols", { timeout: 2000 }, () => {
    expect(codeBlocks("```c++\ncode\n```")).toEqual(["code"]);
  });

  it("accepts an info string with extra words", { timeout: 2000 }, () => {
    expect(codeBlocks("```ts title=x\ncode\n```")).toEqual(["code"]);
  });

  it("still renders plain and language fences", { timeout: 2000 }, () => {
    expect(codeBlocks("```\ncode\n```")).toEqual(["code"]);
    expect(codeBlocks("a\n```ts\nconst a = 1;\n```\nb")).toEqual(["const a = 1;"]);
  });

  it("takes the rest as code for an unclosed fence", { timeout: 2000 }, () => {
    expect(codeBlocks("intro\n```json result-schema\nline1\nline2")).toEqual(["line1\nline2"]);
  });

  it("keeps a line with inline triple backticks as text", { timeout: 2000 }, () => {
    const { container } = render(<SimpleMarkdown content={"```npm i``` then restart\nNext **bold**"} />);
    expect(container.querySelectorAll("pre")).toHaveLength(0);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
  });

  it("does not close a block on a fence line with a language", { timeout: 2000 }, () => {
    expect(codeBlocks("```md\n```ts\nx\n```")).toEqual(["```ts\nx"]);
  });

  it("supports tilde fences", { timeout: 2000 }, () => {
    expect(codeBlocks("~~~python\nprint(1)\n~~~")).toEqual(["print(1)"]);
  });

  it("nests a shorter fence inside a longer one", { timeout: 2000 }, () => {
    expect(codeBlocks("````md\n```js\ncode\n```\n````")).toEqual(["```js\ncode\n```"]);
  });

  it("does not close on a shorter run", { timeout: 2000 }, () => {
    expect(codeBlocks("````\na\n```\nb\n````")).toEqual(["a\n```\nb"]);
  });

  it("does not close a tilde fence with backticks or vice versa", { timeout: 2000 }, () => {
    expect(codeBlocks("~~~\na\n```\nb\n~~~")).toEqual(["a\n```\nb"]);
    expect(codeBlocks("```\na\n~~~\nb\n```")).toEqual(["a\n~~~\nb"]);
  });

  it("strips the opening indent from content", { timeout: 2000 }, () => {
    expect(codeBlocks("  ```\n  x\n   y\n x\n  ```")).toEqual(["x\n y\nx"]);
  });

  it("does not treat a 4-space indented line as a fence", { timeout: 2000 }, () => {
    expect(codeBlocks("    ```")).toEqual([]);
    expect(codeBlocks("```\na\n    ```\nb\n```")).toEqual(["a\n    ```\nb"]);
  });

  it("allows backticks in a tilde fence info string", { timeout: 2000 }, () => {
    expect(codeBlocks("~~~ `weird` info\nx\n~~~")).toEqual(["x"]);
  });

  it("does not close on a fence line with trailing text", { timeout: 2000 }, () => {
    expect(codeBlocks("```\na\n``` b\n```")).toEqual(["a\n``` b"]);
  });

  it("drops Windows line endings from code", { timeout: 2000 }, () => {
    expect(codeBlocks("```\r\na\r\nb\r\n```")).toEqual(["a\nb"]);
  });
});
