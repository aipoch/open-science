/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash, createPublicKey, sign, verify } from 'node:crypto'

export const maxDeltaSize = 64 * 1024 ** 2
const publicKeyPattern = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/
const signaturePattern = /^[A-Za-z0-9+/]{86}==$/

export function deltaArtifact(arch, from, version) {
  const zipPath = `/releases/${version}/aipoch-open-science-${version}-mac-${arch}.zip`
  const path = `${zipPath}.from-${from}.delta`
  return { zipPath, path, name: path.split('/').at(-1) }
}

function publicKey(encoded) {
  if (!publicKeyPattern.test(encoded)) throw new Error('Invalid acceptance Sparkle public key')
  return createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(encoded, 'base64').toString('base64url') }
  })
}

const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64')

// Keep this tuple identical to MacSparkleUpdate.select and release signing.
function pairDescriptor(receipt) {
  return Buffer.from(
    JSON.stringify([
      receipt.from,
      receipt.version,
      receipt.arch,
      receipt.sourceBuild,
      receipt.targetBuild,
      receipt.zipSha512,
      receipt.sha512
    ])
  )
}

export function createDeltaReceipt(
  { arch, run, source, target, rebuiltCDHash, patch, zip },
  secret
) {
  if (secret.asymmetricKeyType !== 'ed25519')
    throw new Error('Acceptance Sparkle signing requires Ed25519')
  const key = Buffer.from(
    createPublicKey(secret).export({ format: 'jwk' }).x,
    'base64url'
  ).toString('base64')
  const signBytes = (bytes) => sign(null, bytes, secret).toString('base64')
  const receipt = {
    ...run,
    arch,
    key,
    from: source.version,
    version: target.version,
    sourceBuild: source.build,
    targetBuild: target.build,
    sourceSha256: source.sha256,
    targetSha256: target.sha256,
    sourceCDHash: source.cdHash,
    targetCDHash: target.cdHash,
    rebuiltCDHash,
    path: deltaArtifact(arch, source.version, target.version).path,
    size: patch.length,
    zipSize: zip.length,
    sha512: sha512(patch),
    zipSha512: sha512(zip),
    signature: signBytes(patch),
    zipSignature: signBytes(zip)
  }
  receipt.pairSignature = signBytes(pairDescriptor(receipt))
  return { ...receipt, receiptSignature: signBytes(Buffer.from(JSON.stringify(receipt))) }
}

export function verifyDeltaEvidence(receipt, { arch, run, source, target }, key = receipt?.key) {
  const { receiptSignature, ...metadata } = receipt ?? {}
  const identity = {
    ...run,
    arch,
    key,
    from: source.version,
    version: target.version,
    sourceBuild: source.build,
    targetBuild: target.build,
    sourceSha256: source.sha256,
    targetSha256: target.sha256,
    sourceCDHash: source.cdHash,
    targetCDHash: target.cdHash,
    rebuiltCDHash: target.cdHash,
    path: deltaArtifact(arch, source.version, target.version).path
  }
  if (
    !Object.entries(identity).every(([name, value]) => metadata[name] === value) ||
    !Number.isSafeInteger(metadata.size) ||
    metadata.size <= 0 ||
    metadata.size > maxDeltaSize ||
    !Number.isSafeInteger(metadata.zipSize) ||
    metadata.zipSize <= metadata.size ||
    ![
      metadata.sha512,
      metadata.zipSha512,
      metadata.signature,
      metadata.zipSignature,
      metadata.pairSignature,
      receiptSignature
    ].every((value) => typeof value === 'string' && signaturePattern.test(value))
  )
    throw new Error('Invalid prepared-delta acceptance evidence')
  const verifier = publicKey(key)
  if (
    !verify(
      null,
      pairDescriptor(metadata),
      verifier,
      Buffer.from(metadata.pairSignature, 'base64')
    ) ||
    !verify(
      null,
      Buffer.from(JSON.stringify(metadata)),
      verifier,
      Buffer.from(receiptSignature, 'base64')
    )
  )
    throw new Error('Invalid prepared-delta acceptance signature')
}

export function verifyDeltaBytes(receipt, patch, zip) {
  const verifier = publicKey(receipt.key)
  for (const [bytes, size, digest, signature] of [
    [patch, receipt.size, receipt.sha512, receipt.signature],
    [zip, receipt.zipSize, receipt.zipSha512, receipt.zipSignature]
  ]) {
    if (
      bytes.length !== size ||
      sha512(bytes) !== digest ||
      !verify(null, bytes, verifier, Buffer.from(signature, 'base64'))
    )
      throw new Error('Prepared-delta acceptance bytes differ from their signed receipt')
  }
}
