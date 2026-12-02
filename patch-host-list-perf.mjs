/**
 * Allow external-only & per-harness filtering on `thread/list` so listing
 * Claude Code or Antigravity sessions never wakes or waits on Codex app-server.
 */
export function patchHostListPerf(source, replace) {
  source = replace(
    source,
    `  "sourceKinds",
  "useStateDbOnly"
]);`,
    `  "sourceKinds",
  "useStateDbOnly",
  "dshExternalOnly",
  "dshHarnessId"
]);`,
    'allow dshExternalOnly and dshHarnessId on thread/list',
  )

  source = replace(
    source,
    `    sourceKinds,
    useStateDbOnly: params.useStateDbOnly === true
  });`,
    `    sourceKinds,
    useStateDbOnly: params.useStateDbOnly === true,
    ...params.dshExternalOnly === true ? { dshExternalOnly: true } : {},
    ...typeof params.dshHarnessId === "string" && params.dshHarnessId ? { dshHarnessId: params.dshHarnessId } : {}
  });`,
    'include dshExternalOnly and dshHarnessId in thread/list cursor fingerprint',
  )

  source = replace(
    source,
    `      const result = await aggregateThreadList({
        query: listRequest,
        records,
        ...this.#options.sharedThreads ? {
          sharedThreads: await this.#options.sharedThreads.list(listRequest.params)
        } : {},
        runtimeFor: (threadId2) => this.#listRuntimeState(threadId2),
        placementOf: (threadId2) => placementById.get(threadId2),
        requestOfficialPage: async (params) => this.#options.externalOnly ? { data: [], nextCursor: null, backwardsCursor: null } : officialThreadListPageFromResponse(
          await this.#officialRuntime.request("thread/list", params)
        )
      });`,
    `      const dshExternalOnly = request.params?.dshExternalOnly === true;
      const dshHarnessId = typeof request.params?.dshHarnessId === "string" && request.params.dshHarnessId ? request.params.dshHarnessId : null;
      const filteredRecords = dshHarnessId ? records.filter((record) => record.harnessId === dshHarnessId) : records;
      const result = await aggregateThreadList({
        query: listRequest,
        records: filteredRecords,
        ...this.#options.sharedThreads ? {
          sharedThreads: await this.#options.sharedThreads.list(listRequest.params)
        } : {},
        runtimeFor: (threadId2) => this.#listRuntimeState(threadId2),
        placementOf: (threadId2) => placementById.get(threadId2),
        requestOfficialPage: async (params) => (this.#options.externalOnly || dshExternalOnly) ? { data: [], nextCursor: null, backwardsCursor: null } : officialThreadListPageFromResponse(
          await this.#officialRuntime.request("thread/list", params)
        )
      });`,
    'skip official Codex thread/list when listing external engines',
  )

  return source
}
