import { createAdmin } from './auth.mjs';
const mode = process.argv[2];
if (!['init','reset'].includes(mode)) throw Error('Action admin invalide');
const password = await createAdmin(process.env.DATA_DIR || '/data', mode==='reset');
if (password) console.log('\nMot de passe administrateur PowerPilot AI (à conserver) :\n\n'+password+'\n');
