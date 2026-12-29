/** The rename of a 3.0.0 database's tables (`Qcli<Base>` -> `Qd<Base>`), run by the migration runner before any store opens. */
export { upgradeTablesFrom300, OLD_TABLE_PREFIX, type QdTableUpgradeOptions, type QdTableUpgradeResult } from '../../plugins/databases/upgrade-tables';
