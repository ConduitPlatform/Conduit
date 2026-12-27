import { Sequelize } from 'sequelize';

/**
 * Sequelize deletes the column descriptions (`meta`) from the rows of every query that
 * has no type, its own included. Since version 3.5 the driver adds them as a property
 * that cannot be deleted, so such a query fails after it ran. It gets a copy of the rows
 * where that works.
 */
export function configureMariadb(sequelize: Sequelize) {
  if (sequelize.getDialect() !== 'mariadb') return sequelize;
  const { dialect } = sequelize as any;
  dialect.Query = class extends dialect.Query {
    formatResults(data: any) {
      if (!Array.isArray(data) || !this.isRawQuery()) return super.formatResults(data);
      const { meta } = data as any;
      return super.formatResults(Object.assign([...data], { meta }));
    }
  };
  return sequelize;
}
