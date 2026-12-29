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
-- Plugin tables with names stored by 3.0.0: event sources, package names, a removed permission name.
CREATE TABLE "QcliScheduledEvents" ("Id" TEXT NOT NULL PRIMARY KEY, "Source" TEXT NOT NULL, "DataJson" TEXT NOT NULL);
CREATE TABLE "QcliEventOutbox" ("Id" TEXT NOT NULL PRIMARY KEY, "OptionsJson" TEXT NULL, "DataJson" TEXT NOT NULL);
CREATE TABLE "QcliFlows" ("Id" TEXT NOT NULL PRIMARY KEY, "TriggerEvent" TEXT NULL, "TriggerFilter" TEXT NULL, "DraftJson" TEXT NULL, "RunnersJson" TEXT NULL, "OriginSource" TEXT NULL);
CREATE TABLE "QcliFlowVersions" ("Id" TEXT NOT NULL PRIMARY KEY, "DefinitionJson" TEXT NOT NULL);
CREATE TABLE "QcliFlowActions" ("Id" TEXT NOT NULL PRIMARY KEY, "DefinitionJson" TEXT NOT NULL);
CREATE TABLE "QcliConfig" ("Provider" TEXT NOT NULL, "Section" TEXT NOT NULL, "Version" INTEGER NOT NULL, "Data" TEXT NOT NULL, "UpdatedAt" TEXT NOT NULL, PRIMARY KEY ("Provider", "Section"));
INSERT INTO "QcliScheduledEvents" VALUES ('s1', 'qcli/orders', '{"x":1}');
INSERT INTO "QcliEventOutbox" VALUES ('o1', '{"source":"qcli/jobs"}', '{"a":"qcli/flows"}');
INSERT INTO "QcliFlows" VALUES ('f1', 'qcli/orders:created', '{"from":"qcli/orders"}', '{"steps":[{"type":"x","by":"qcli/jobs"}],"runners":{"permission":"dashboard:install"}}', '{"permission":"dashboard:install","also":"dashboard:*"}', '@qodalis/cli-server-plugin-jobs');
INSERT INTO "QcliFlowVersions" VALUES ('v1', '{"trigger":"qcli/orders:created","runners":["dashboard:*"]}');
INSERT INTO "QcliFlowActions" VALUES ('a1', '{"run":{"command":"x"},"permission":"dashboard:install","source":"qcli/flows"}');
INSERT INTO "QcliConfig" VALUES ('admin', 'console', 1, '{"installPermission":"dashboard:install","other":"keep qcli/ words"}', '2026-12-01T10:00:00.000Z');
