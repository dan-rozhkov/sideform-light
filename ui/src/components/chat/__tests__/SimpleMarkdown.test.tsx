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
});
