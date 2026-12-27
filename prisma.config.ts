import 'dotenv/config';
import { definePrismaConfig } from 'prisma/config';
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config';
// Opcjonalne rozszerzenia (np. pgvector):
// import pgvector from '@prisma/orm-extension-pgvector/control';

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  throw new Error('Brak zmiennej środowiskowej DATABASE_URL w pliku .env lub środowisku.');
}

export default definePrismaConfig({
  orm: ormConfig({
    // Ścieżka do pliku kontraktu danych (zastępuje dawne schema.prisma)
    // Wszystkie ścieżki względne są liczone względem położenia prisma.config.ts
    contract: './src/prisma/contract.prisma',

    // Opcjonalnie: katalog wyjściowy dla wygenerowanych plików contract.json i contract.d.ts
    // Domyślnie generowane są obok pliku kontraktu
    output: './src/prisma/generated',

    // Konfiguracja połączenia z bazą PostgreSQL
    db: {
      connection: databaseUrl,
    },

    // Opcjonalnie: katalog z migracjami (względem prisma.config.ts)
    migrations: {
      dir: './src/prisma/migrations',
    },

    // Opcjonalnie: rozszerzenia bazy danych (np. pgvector)
    // extensions: [pgvector],
  }),

  // Opcjonalnie: konfiguracja skills dla asystentów AI (`npx prisma skills sync`)
  // skills: {
  //   agents: ['claude'],
  // },
});
