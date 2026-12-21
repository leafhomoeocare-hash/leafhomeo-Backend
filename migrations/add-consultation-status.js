const { Sequelize } = require('sequelize');
require('dotenv').config();

const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_USER,
  process.env.DB_PASSWORD,
  {
    host: process.env.DB_HOST,
    dialect: 'postgres',
    logging: false,
    timezone: '+05:30',
    dialectOptions: {}
  }
);

async function addConsultationStatus() {
  try {
    console.log('Starting consultation status migration...');

    const queryInterface = sequelize.getQueryInterface();
    const tableInfo = await queryInterface.describeTable('consultations');

    if (tableInfo.status) {
      console.log('✅ status column already exists, skipping');
      process.exit(0);
    }

    await queryInterface.addColumn('consultations', 'status', {
      type: Sequelize.ENUM('draft', 'submitted'),
      allowNull: false,
      defaultValue: 'submitted',
    });

    console.log('✅ Consultation status column added successfully');
    process.exit(0);
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exit(1);
  }
}

addConsultationStatus();
