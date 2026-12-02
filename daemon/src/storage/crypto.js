'use strict';

const crypto = require('crypto');

// Cifra y descifra los registros que esperan en la cola local, para que
// nadie pueda leerlos abriendo el archivo en el disco.

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

// Cada registro usa un IV nuevo al azar. El authTag sirve para detectar si
// alguien modifico el dato cifrado.
function encrypt(plainObject, key) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObject), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

function decrypt({ ciphertext, iv, authTag }, key) {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8'));
}

module.exports = { encrypt, decrypt };
