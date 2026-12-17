import { describe, expect, it } from "vitest";
import { MCP_PAGE_SIZE, clampPage } from "./paging";

describe("MCP 分页", () => {
  it("总页数至少 1 页，当前页越界时钳回末页", () => {
    expect(clampPage(0, 0, MCP_PAGE_SIZE)).toEqual({ page: 0, pages: 1 }); // 空集仍 1 页
    expect(clampPage(2, 6, MCP_PAGE_SIZE)).toEqual({ page: 1, pages: 2 });
    expect(clampPage(9, 12, MCP_PAGE_SIZE)).toEqual({ page: 2, pages: 3 }); // 越界钳回末页
    expect(clampPage(-1, 12, MCP_PAGE_SIZE)).toEqual({ page: 0, pages: 3 }); // 负数钳回首
  });
});
