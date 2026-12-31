import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentDraft } from "@/lib/documents";
import type { ImportOptions } from "@/lib/ipc/library";
import { ImportOptionsContext, useImportActions } from "./importStages";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    videos: { addLocal: vi.fn(), addLocalBatch: vi.fn() },
    downloads: { enqueue: vi.fn() },
    webdavImport: { importStream: vi.fn() },
    documents: { import: vi.fn() },
    subscriptions: { create: vi.fn() },
    onlineStudy: { createLecture: vi.fn().mockResolvedValue({ status: "needLogin" }) },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function actions(options: ImportOptions) {
  return renderHook(() => useImportActions(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ImportOptionsContext.Provider value={options}>{children}</ImportOptionsContext.Provider>
    ),
  }).result.current;
}

const draft = {} as DocumentDraft;

describe("useImportActions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("every way of importing carries the folder it was started from (#177)", () => {
    const imports = actions({ folderId: "ch1" });

    void imports.addLocal("c1", "/a.mp4", 9000);
    void imports.addBatch("c1", ["/a.mp4"]);
    void imports.enqueue("c1", [{ url: "u1" }, { url: "u2" }]);
    void imports.importStream("c1", [{ url: "u", title: "t" }]);
    void imports.importDocument("c1", "/book.pdf", draft, [], false);
    void imports.subscribe("c1", "https://list", "合集", ["u1"], true);
    void imports.createLecture("c1", { url: "https://b", title: "一" });

    expect(mockIpc.videos.addLocal).toHaveBeenCalledWith("c1", "/a.mp4", 9000, { folderId: "ch1" });
    expect(mockIpc.videos.addLocalBatch).toHaveBeenCalledWith("c1", ["/a.mp4"], { folderId: "ch1" });
    expect(mockIpc.downloads.enqueue).toHaveBeenCalledWith("c1", [
      { url: "u1", folderId: "ch1" },
      { url: "u2", folderId: "ch1" },
    ]);
    expect(mockIpc.webdavImport.importStream).toHaveBeenCalledWith("c1", [{ url: "u", title: "t" }], "ch1");
    expect(mockIpc.documents.import).toHaveBeenCalledWith("c1", "/book.pdf", draft, [], false, "ch1");
    expect(mockIpc.subscriptions.create).toHaveBeenCalledWith("c1", "https://list", "合集", ["u1"], {
      folderId: "ch1",
      subtitleOnly: true,
    });
    expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledWith("c1", { url: "https://b", title: "一" }, undefined, "ch1");
  });

  it("downloads carry the chosen stages next to the folder", () => {
    const importStages = { slides: true, slidesOcr: false, chapters: true };
    void actions({ importStages, folderId: null }).enqueue("c1", [{ url: "u1" }]);
    expect(mockIpc.downloads.enqueue).toHaveBeenCalledWith("c1", [{ url: "u1", importStages, folderId: null }]);
  });
});
