-- A 3.0.0 database as the migration runner leaves it (SQLite): the history tables and the tables of two plugins under the
-- default prefix `Qcli`, with their keys and indexes, and rows. Used by the upgrade tests; never edited.
CREATE TABLE "QcliMigrations" ("Source" TEXT NOT NULL, "Id" TEXT NOT NULL, "Name" TEXT NOT NULL, "Checksum" TEXT NULL, "AppliedAt" TEXT NOT NULL, "DurationMs" INTEGER NOT NULL, "AppliedBy" TEXT NULL, "RunId" TEXT NULL, CONSTRAINT "PK_QcliMigrations" PRIMARY KEY ("Source", "Id"));
CREATE TABLE "QcliMigrationRuns" ("Id" TEXT NOT NULL, "Direction" TEXT NOT NULL, "Target" TEXT NULL, "Trigger" TEXT NOT NULL, "Actor" TEXT NULL, "StartedAt" TEXT NOT NULL, "FinishedAt" TEXT NULL, "Status" TEXT NOT NULL, "Error" TEXT NULL, "Applied" TEXT NULL, CONSTRAINT "PK_QcliMigrationRuns" PRIMARY KEY ("Id"));
CREATE TABLE "QcliUsers" ("Id" TEXT NOT NULL PRIMARY KEY, "Name" TEXT NOT NULL);
CREATE UNIQUE INDEX "IX_QcliUsers_Name" ON "QcliUsers" ("Name");
CREATE TABLE "QcliGroups" ("Id" TEXT NOT NULL PRIMARY KEY, "Name" TEXT NOT NULL);
CREATE TABLE "AcmeOrders" ("Id" TEXT NOT NULL PRIMARY KEY);
INSERT INTO "QcliMigrations" VALUES ('qcli-users', '1', 'users and groups', 'old-checksum', '2026-12-01T10:00:00.000Z', 5, 'startup', NULL);
INSERT INTO "QcliMigrations" VALUES ('app', '1', 'the host''s own migration', NULL, '2026-12-01T10:00:00.000Z', 3, 'startup', NULL);
INSERT INTO "QcliMigrationRuns" VALUES ('r1', 'up', NULL, 'startup', NULL, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.000Z', 'succeeded', NULL, '[]');
INSERT INTO "QcliUsers" VALUES ('u1', 'mo');
INSERT INTO "QcliUsers" VALUES ('u2', 'ana');
INSERT INTO "QcliGroups" VALUES ('g1', 'admin');
INSERT INTO "AcmeOrders" VALUES ('o1');
