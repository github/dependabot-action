import * as core from '@actions/core'
import Docker from 'dockerode'
import {Readable} from 'stream'
import {validImageRepository} from './utils'

const MAX_RETRIES = 5 // Maximum number of retries
const INITIAL_DELAY_MS = 5000 // Initial delay in milliseconds for backoff

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

const endOfStream = async (docker: Docker, stream: Readable): Promise<void> => {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(stream, (err: Error | null) =>
      err ? reject(err) : resolve(undefined)
    )
  })
}

export type MetricReporter = (
  metricName: string,
  metricType: 'increment' | 'gauge',
  value: number,
  additionalTags?: Record<string, string>
) => Promise<void>

export function getOrgFromImage(imageName: string): string {
  const parts = imageName.split('/')
  if (parts.length >= 3 && parts[0] === 'ghcr.io') {
    return parts[1] // The domain is always the second part
  }
  return 'unknown' // Fallback case if structure is unexpected
}

/** Fetch the configured updater image, if it isn't already available. */
export const ImageService = {
  /** Returns the container engine's version details, or null if they can't be retrieved. */
  async getDockerVersion(
    docker = new Docker()
  ): Promise<Docker.DockerVersion | null> {
    try {
      return await docker.version()
    } catch (error: unknown) {
      core.debug(
        `Unable to determine Docker version: ${(error as Error).message}`
      )
      return null
    }
  },

  async pull(
    imageName: string,
    sendMetric?: MetricReporter,
    force = false
  ): Promise<void> {
    /*
      This method fetches images hosted on GitHub or Azure infrastructure.

      We expose the `fetch_image` utility method to allow us to pull in arbitrary images for unit tests.
    */
    if (!validImageRepository(imageName)) {
      throw new Error(
        'Only images distributed via docker.pkg.github.com, ghcr.io or azure-api.net can be fetched'
      )
    }

    const docker = new Docker()
    const org = getOrgFromImage(imageName)
    try {
      const image = await docker.getImage(imageName).inspect()
      if (!force) {
        core.info(`Resolved ${imageName} to existing ${image.RepoDigests}`)
        return
      } // else fallthrough to pull
    } catch (e: unknown) {
      if (e instanceof Error && !e.message.includes('no such image')) {
        throw e
      } // else fallthrough to pull
    }

    const auth = {} // Images are public so not authentication info is required
    await this.fetchImageWithRetry(imageName, auth, docker, sendMetric, org)
  },

  /* Retrieve the image using the auth details provided, if any with retry and backoff */
  async fetchImageWithRetry(
    imageName: string,
    auth = {},
    docker = new Docker(),
    sendMetric: MetricReporter | undefined,
    org: string
  ): Promise<void> {
    let attempt = 0

    while (attempt < MAX_RETRIES) {
      try {
        core.info(`Pulling image ${imageName} (attempt ${attempt + 1})...`)
        /* To avoid sending metrics during unit tests (fetch_image) */
        if (sendMetric) {
          await sendMetric('ghcr_image_pull', 'increment', 1, {
            org
          })
        }
        const stream = await docker.pull(imageName, {authconfig: auth})
        await endOfStream(docker, new Readable().wrap(stream))
        core.info(`Pulled image ${imageName}`)
        return // Exit on success
      } catch (error) {
        if (!(error instanceof Error)) throw error // Ensure error is an instance of Error

        // Handle 429 Too Many Requests separately
        if (
          error.message.includes('429 Too Many Requests') ||
          error.message.toLowerCase().includes('too many requests')
        ) {
          attempt++ // Only increment attempt on 429
          if (attempt >= MAX_RETRIES) {
            core.error(
              `Failed to pull image ${imageName} after ${MAX_RETRIES} attempts.`
            )
            throw error
          }

          // Add jitter to avoid synchronization issues
          const baseDelay = INITIAL_DELAY_MS * Math.pow(2, attempt)
          const jitter = Math.random() * baseDelay
          const delay = baseDelay / 2 + jitter

          core.warning(
            `Received Too Many Requests error. Retrying in ${(delay / 1000).toFixed(2)} seconds...`
          )
          await sleep(delay)
        } else {
          // Non-429 errors should NOT be retried
          core.error(`Fatal error pulling image ${imageName}: ${error.message}`)
          throw error // Exit immediately
        }
      }
    }
  }
}
