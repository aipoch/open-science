// Legacy rows have no owner. Expire them before accepting project-scoped grants.
const projectFolderGrantsMigration = {
  id: '0061_project_folder_grants',
  statements: [
    'DROP TABLE "GrantedLocalRoot"',
    `CREATE TABLE IF NOT EXISTS "GrantedLocalRoot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "access" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "GrantedLocalRoot_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "GrantedLocalRoot_access_check" CHECK ("access" IN ('ro', 'rw'))
);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "GrantedLocalRoot_projectId_path_key" ON "GrantedLocalRoot"("projectId", "path");`
  ],
  verifiers: [{ kind: 'column-exists', version: 1, table: 'GrantedLocalRoot', column: 'projectId' }]
} as const

export { projectFolderGrantsMigration }
