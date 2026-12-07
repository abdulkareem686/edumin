// Password generation for student accounts.
//
// A generated password is shown to the teacher/administrator exactly once and
// only the argon2 hash is stored. The alphabet omits characters that are easy
// to confuse when read aloud or copied by hand (0/O, 1/l/I).
const crypto = require('crypto');

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const ALL = UPPER + LOWER + DIGITS;

function pick(alphabet) {
    return alphabet[crypto.randomInt(0, alphabet.length)];
}

function shuffle(characters) {
    for (let i = characters.length - 1; i > 0; i -= 1) {
        const j = crypto.randomInt(0, i + 1);
        [characters[i], characters[j]] = [characters[j], characters[i]];
    }
    return characters;
}

/**
 * Generate a readable password with at least one upper-case letter, one
 * lower-case letter and one digit.
 */
function generatePassword(length = 10) {
    const size = Math.max(8, Number(length) || 10);
    const characters = [pick(UPPER), pick(LOWER), pick(DIGITS)];

    while (characters.length < size) {
        characters.push(pick(ALL));
    }

    return shuffle(characters).join('');
}

module.exports = { generatePassword };
