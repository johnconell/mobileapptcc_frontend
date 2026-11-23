const crypto = require('crypto');

module.exports = {
  CryptoDigestAlgorithm: {
    SHA256: 'SHA-256',
    SHA384: 'SHA-384',
    SHA512: 'SHA-512',
    MD5: 'MD5',
  },
  getRandomBytesAsync: async (length) => {
    return new Uint8Array(crypto.randomBytes(length));
  },
  randomUUID: () => crypto.randomUUID(),
  digestStringAsync: async (algo, str) => {
    const hash = crypto.createHash(algo.toLowerCase().replace('-', ''));
    hash.update(str);
    return hash.digest('hex');
  },
};
