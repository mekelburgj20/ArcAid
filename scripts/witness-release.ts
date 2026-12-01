/**
 * Arcaid Witness release signing (W100, ADR 0040).
 *
 * Signs a cabinet build for the self-update channel, or checks a signature.
 * A release is a version AND a build (W134, ADR 0049), and both are read out of
 * the ELF's own `AW-BUILD-ID[<version>+<build>]` marker: nobody types a build
 * number. Two Ed25519 (RFC 8032 pure) signatures are made with one key:
 *
 *     AW1  over  "AW1 <version>\n"          ||  the ELF   (cabinets up to 1.3.x)
 *     AW2  over  "AW2 <version> <build>\n"  ||  the ELF   (cabinets from 1.4.0)
 *
 * printed as two lines, `AW1 <base64>` and `AW2 <base64>`, and written beside
 * the ELF as `<elf>.sig`. Upload the ELF and BOTH lines at Super Admin ->
 * Witness releases and logs; the server verifies them with the same public key
 * the cabinet app has compiled in.
 *
 * Usage:
 *   npm run witness-release -- sign   --elf <path> [--version <x.y.z>] [--key <pem>]
 *   npm run witness-release -- verify --elf <path> [--version <x.y.z>] [--sig <file | text>]
 *   npm run witness-release -- --help
 *
 * THE PRIVATE KEY IS NEVER PRINTED. It is read from `--key` (default
 * ~/.arcaid-witness/release-signing-key.pem, PKCS#8 PEM) only to sign, and no
 * message this tool prints carries any of its contents. Keep a backup of it
 * outside this PC: losing it ends automatic updates for every installed
 * cabinet until a build with a new public key is installed by hand.
 *
 * Node built-ins only (plus the shared signature module in src/utils).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    WITNESS_RELEASE_PUBLIC_KEY_HEX,
    isElf,
    parseSignatureLines,
    readBuildId,
    releaseSignedMessage,
    releaseSignedMessage2,
    verifyReleaseSignature,
    verifyReleaseSignature2,
} from '../src/utils/witnessReleaseSignature.js';
import { isReleaseVersion, type ReleaseId } from '../src/utils/witnessVersion.js';

/** Raised for user-facing failures — printed without a stack trace. */
class CliError extends Error {}

const DEFAULT_KEY = path.join(os.homedir(), '.arcaid-witness', 'release-signing-key.pem');

const HELP = `
witness-release — sign an Arcaid Witness cabinet build, or check a signature.

Usage:
  npm run witness-release -- sign   --elf <path> [--version <x.y.z>] [--key <pem>]
  npm run witness-release -- verify --elf <path> [--version <x.y.z>] [--sig <file | text>]

sign
  Reads the version and build from the ELF's AW-BUILD-ID marker, signs both
  "AW1 <version>\\n" + the ELF and "AW2 <version> <build>\\n" + the ELF with the
  release key, checks both against the public key baked into the server and the
  cabinet app, prints them as two lines and writes them to <elf>.sig. Paste both
  lines when you upload. --version, when given, must be the file's own.
  --key defaults to ${DEFAULT_KEY} (PKCS#8 PEM). The key is never printed.

verify
  Checks a signature against the baked public key. --sig is the base64 text or
  a path to a file holding it; it defaults to <elf>.sig.

A build from before 1.4.0 has no marker: it can be verified (with --version and
its one-line signature) but not signed.
`.trim();

interface Flags {
    elf?: string;
    version?: string;
    key?: string;
    sig?: string;
    help: boolean;
}

function parseArgs(argv: string[]): { command: string | undefined; flags: Flags } {
    const flags: Flags = { help: false };
    const positional: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--help' || arg === '-h') { flags.help = true; continue; }
        const eq = /^--([a-z]+)=(.*)$/s.exec(arg);
        let name: string;
        let value: string | undefined;
        if (eq) {
            name = eq[1]!;
            value = eq[2]!;
        } else if (arg.startsWith('--')) {
            name = arg.slice(2);
            value = argv[i + 1];
            if (value === undefined || value.startsWith('--')) throw new CliError(`Missing value for --${name}`);
            i++;
        } else {
            positional.push(arg);
            continue;
        }
        switch (name) {
            case 'elf': flags.elf = value; break;
            case 'version': flags.version = value; break;
            case 'key': flags.key = value; break;
            case 'sig': flags.sig = value; break;
            default: throw new CliError(`Unknown flag --${name}. Run --help for usage.`);
        }
    }
    return { command: positional[0], flags };
}

function requireVersion(flags: Flags): string {
    const version = (flags.version ?? '').trim();
    if (!version) throw new CliError('--version is required (for example --version 1.1.0).');
    if (!isReleaseVersion(version)) {
        throw new CliError(`"${version}" is not a release version: use a dotted-numeric triple such as 1.1.0 (no suffix, no leading zeros).`);
    }
    return version;
}

/** W134 - who the file says it is. Refuses a file nobody could release. */
function requireBuildId(elf: Buffer, flags: Flags): ReleaseId {
    const id = readBuildId(elf);
    if (id === 'none') throw new CliError('This ELF has no valid AW-BUILD-ID marker, so it cannot be released (builds from 1.4.0 have one).');
    if (id === 'many') throw new CliError('This ELF has more than one AW-BUILD-ID marker, so it cannot be released.');
    if (flags.version !== undefined && requireVersion(flags) !== id.version) {
        throw new CliError(`This ELF is ${id.version} build ${id.build}, not version ${flags.version.trim()}.`);
    }
    return id;
}

function readElf(flags: Flags): { elfPath: string; elf: Buffer } {
    if (!flags.elf) throw new CliError('--elf is required.');
    const elfPath = path.resolve(process.cwd(), flags.elf);
    if (!fs.existsSync(elfPath)) throw new CliError(`ELF not found at ${elfPath}.`);
    const elf = fs.readFileSync(elfPath);
    if (!isElf(elf)) throw new CliError(`${elfPath} is not an ELF executable (it does not start with \\x7fELF).`);
    return { elfPath, elf };
}

/** The private key as a KeyObject. Any failure is reported WITHOUT the file's contents. */
function loadPrivateKey(keyPath: string): crypto.KeyObject {
    if (!fs.existsSync(keyPath)) throw new CliError(`No signing key at ${keyPath} (pass --key).`);
    let key: crypto.KeyObject;
    try {
        key = crypto.createPrivateKey({ key: fs.readFileSync(keyPath), format: 'pem' });
    } catch {
        throw new CliError(`Could not read the signing key at ${keyPath}: expected a PKCS#8 PEM private key.`);
    }
    if (key.asymmetricKeyType !== 'ed25519') {
        throw new CliError(`The key at ${keyPath} is not an Ed25519 key.`);
    }
    return key;
}

/** The raw public half (hex) of a private key. Only the PUBLIC key is ever derived or shown. */
function publicHexOf(privateKey: crypto.KeyObject): string {
    const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' }) as { x?: string };
    return Buffer.from(jwk.x ?? '', 'base64url').toString('hex');
}

function cmdSign(flags: Flags): void {
    const { elfPath, elf } = readElf(flags);
    const id = requireBuildId(elf, flags);
    const keyPath = path.resolve(flags.key ?? DEFAULT_KEY);
    const privateKey = loadPrivateKey(keyPath);

    const pub = publicHexOf(privateKey);
    if (pub !== WITNESS_RELEASE_PUBLIC_KEY_HEX) {
        throw new CliError(
            `The key at ${keyPath} is not the release key: its public half is ${pub}, ` +
            `the server and the cabinet app expect ${WITNESS_RELEASE_PUBLIC_KEY_HEX}. Nothing was signed.`,
        );
    }

    const sig = crypto.sign(null, releaseSignedMessage(id.version, elf), privateKey).toString('base64');
    const sig2 = crypto.sign(null, releaseSignedMessage2(id, elf), privateKey).toString('base64');
    if (!verifyReleaseSignature(id.version, elf, sig) || !verifyReleaseSignature2(id, elf, sig2)) {
        throw new CliError('The new signatures do not verify against the baked public key. Nothing was written.');
    }
    const sigPath = `${elfPath}.sig`;
    const lines = `AW1 ${sig}\nAW2 ${sig2}`;
    fs.writeFileSync(sigPath, `${lines}\n`);
    const sha256 = crypto.createHash('sha256').update(elf).digest('hex');
    console.log(lines);
    console.error(`Signed ${path.basename(elfPath)} as ${id.version} build ${id.build} (${elf.length} bytes, sha256 ${sha256}).`);
    console.error(`Signature written to ${sigPath}.`);
}

function cmdVerify(flags: Flags): void {
    const { elfPath, elf } = readElf(flags);
    const source = flags.sig ?? `${elfPath}.sig`;
    let sig = source;
    if (fs.existsSync(source) && fs.statSync(source).isFile()) {
        sig = fs.readFileSync(source, 'utf8');
    } else if (flags.sig === undefined) {
        throw new CliError(`No --sig given and no ${source} found.`);
    }
    const name = path.basename(elfPath);
    if (readBuildId(elf) === 'none') {
        // Before 1.4.0: one signature, and the version is the caller's word.
        const version = requireVersion(flags);
        if (!verifyReleaseSignature(version, elf, sig)) {
            throw new CliError(`FAILED: the signature does not verify for ${name} as version ${version}.`);
        }
        console.log(`OK: the signature verifies for ${name} as version ${version} (a build from before 1.4.0: AW1 only).`);
        return;
    }
    const id = requireBuildId(elf, flags);
    const sigs = parseSignatureLines(sig);
    if (!sigs) throw new CliError('FAILED: expected exactly two signature lines, "AW1 <base64>" and "AW2 <base64>".');
    const ok1 = verifyReleaseSignature(id.version, elf, sigs.sig);
    const ok2 = verifyReleaseSignature2(id, elf, sigs.sig2);
    if (!ok1 || !ok2) {
        const bad = [ok1 ? '' : 'AW1', ok2 ? '' : 'AW2'].filter(Boolean).join(' and ');
        throw new CliError(`FAILED: ${bad} does not verify for ${name} as ${id.version} build ${id.build}.`);
    }
    console.log(`OK: AW1 and AW2 both verify for ${name} as ${id.version} build ${id.build}.`);
}

function main(): void {
    const { command, flags } = parseArgs(process.argv.slice(2));
    if (!command || flags.help) {
        console.log(HELP);
        return;
    }
    switch (command) {
        case 'sign': cmdSign(flags); break;
        case 'verify': cmdVerify(flags); break;
        default: throw new CliError(`Unknown command "${command}". Run --help for usage.`);
    }
}

try {
    main();
} catch (err) {
    if (err instanceof CliError) {
        console.error(`Error: ${err.message}`);
    } else {
        // Never a stack that could carry key material: only the error's class.
        console.error(`Unexpected error (${err instanceof Error ? err.name : 'unknown'}).`);
    }
    process.exitCode = 1;
}
