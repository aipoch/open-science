// Keep team links in separate tables so existing literature and journal tables stay unchanged.
const teamLiteratureLinksMigration = {
  id: '0061_team_literature_links',
  statements: [
    `CREATE TABLE "TeamJournalDatasetLink" (
    "datasetId" TEXT NOT NULL PRIMARY KEY,
    "teamScopeKey" TEXT NOT NULL,
    "remoteId" TEXT NOT NULL,
    "remoteRevision" INTEGER NOT NULL,
    "remoteSha256" TEXT NOT NULL,
    "displaySource" TEXT NOT NULL,
    "ownerDisplayName" TEXT NOT NULL DEFAULT '',
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TeamJournalDatasetLink_datasetId_fkey" FOREIGN KEY ("datasetId") REFERENCES "JournalDataset" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);`,
    `CREATE TABLE "TeamLiteratureLocalLink" (
    "teamScopeKey" TEXT NOT NULL,
    "remoteItemId" TEXT NOT NULL,
    "localItemId" TEXT NOT NULL,
    "syncedMetadataRevision" INTEGER NOT NULL DEFAULT 1,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("teamScopeKey", "remoteItemId"),
    CONSTRAINT "TeamLiteratureLocalLink_localItemId_fkey" FOREIGN KEY ("localItemId") REFERENCES "LiteratureItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);`,
    `CREATE INDEX "TeamJournalDatasetLink_teamScopeKey_idx" ON "TeamJournalDatasetLink"("teamScopeKey");`,
    `CREATE UNIQUE INDEX "TeamJournalDatasetLink_teamScopeKey_remoteId_key" ON "TeamJournalDatasetLink"("teamScopeKey", "remoteId");`,
    `CREATE INDEX "TeamLiteratureLocalLink_localItemId_idx" ON "TeamLiteratureLocalLink"("localItemId");`
  ] as const,
  verifiers: [
    { kind: 'table-exists', version: 1, table: 'TeamJournalDatasetLink' },
    { kind: 'table-exists', version: 1, table: 'TeamLiteratureLocalLink' }
  ] as const
} as const

export { teamLiteratureLinksMigration }
