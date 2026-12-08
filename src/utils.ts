import stream, {Writable} from 'stream'
import {DependencyFile} from './config-types'

const AZURE_REGISTRY_RE = /^[\w-.]*\.azure-api\.net\//

const base64Decode = (str: string): string =>
  Buffer.from(str, 'base64').toString('binary')

export const base64DecodeDependencyFile = (
  file: DependencyFile
): DependencyFile => {
  const fileCopy = JSON.parse(JSON.stringify(file))
  fileCopy.content = base64Decode(fileCopy.content)
  return fileCopy
}

export const outStream = (prefix: string): Writable => {
  return new stream.Writable({
    write(chunk, _, next) {
      process.stderr.write(`${prefix} | ${chunk.toString()}`)
      next()
    }
  })
}

export const errStream = (prefix: string): Writable => {
  return new stream.Writable({
    write(chunk, _, next) {
      process.stderr.write(`${prefix} | ${chunk.toString()}`)
      next()
    }
  })
}

/**
 * Extracts the SHA from an updater image string.
 * @param updaterImage - Image string in the format "image:sha" or "registry/image:sha"
 * @returns The SHA part after the last colon, or null if no colon is found
 */
export const extractUpdaterSha = (updaterImage: string): string | null => {
  const match = updaterImage.match(/:([^:]*)$/)
  return match ? match[1] : null
}

export const MIN_DOCKER_MAJOR_VERSION = 23
// Docker 23.0 shipped Engine API 1.42
const MIN_DOCKER_API_VERSION: [number, number] = [1, 42]

export type DockerVersionInfo = {
  Version?: string
  ApiVersion?: string
  Components?: Array<{Name?: string}>
}

/**
 * @param info - Version details reported by the container engine
 * @returns False only when the engine is confidently identified as Docker older than v23
 */
export const isDockerVersionSupported = (info: DockerVersionInfo): boolean => {
  // Podman reports its own version and an older compat API version, but can pull zstd images
  if (info.Components?.some(c => /podman/i.test(c.Name ?? ''))) {
    return true
  }

  const version = info.Version?.match(/^(\d+)\.\d+/)
  if (version) {
    return Number(version[1]) >= MIN_DOCKER_MAJOR_VERSION
  }

  const api = info.ApiVersion?.match(/^(\d+)\.(\d+)/)
  if (api) {
    const [major, minor] = [Number(api[1]), Number(api[2])]
    const [minMajor, minMinor] = MIN_DOCKER_API_VERSION
    return major > minMajor || (major === minMajor && minor >= minMinor)
  }

  return true
}

/**
 * @param imageName - Image string including repository
 * @returns True if the given imageName is from a permissible repository
 */
export const validImageRepository = (imageName: string): boolean => {
  return (
    imageName.startsWith('ghcr.io/') ||
    imageName.startsWith('docker.pkg.github.com/') ||
    AZURE_REGISTRY_RE.test(imageName)
  )
}
