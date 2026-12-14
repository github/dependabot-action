import * as core from '@actions/core'
import * as github from '@actions/github'
import * as httpClient from '@actions/http-client'
import {
  ApiClient,
  Credential,
  CredentialFetchingError,
  JobDetails
} from './api-client'
import {PROXY_IMAGE_NAME, updaterImageName} from './docker-tags'
import {ImageService, MetricReporter} from './image-service'
import {getJobParameters} from './inputs'
import {Updater} from './updater'
import {isDockerVersionSupported} from './utils'

type Context = typeof github.context

export enum DependabotErrorType {
  Unknown = 'actions_workflow_unknown',
  Image = 'actions_workflow_image',
  UpdateRun = 'actions_workflow_updater'
}

const FALLBACK_CONTAINER_REGISTRY =
  'dependabot-acr-apim-production.azure-api.net'
const FEATURE_DISABLE_GHCR_PULL = 'disable-ghcr-pull'
const FEATURE_PULL_FROM_AZURE = 'azure-registry-backup'
const DOCKER_VERSION_CHANGELOG_URL =
  'https://github.blog/changelog/2026-12-08-dependabot-will-require-docker-v23-or-higher-ga/'

let jobId: number

export async function run(context: Context): Promise<void> {
  try {
    botSay('starting update')

    // Retrieve JobParameters from the Actions environment
    const params = getJobParameters(context)

    // The parameters will be null if the Action environment
    // is not a valid Dependabot-triggered dynamic event.
    if (params === null) {
      botSay('finished: nothing to do')
      return // TODO: This should be setNeutral in future
    }

    // Use environment variables if set and not empty, otherwise use parameters.
    // The param values of job token and credentials token are kept to support backwards compatibility.
    const jobToken = process.env.GITHUB_DEPENDABOT_JOB_TOKEN || params.jobToken
    const credentialsToken =
      process.env.GITHUB_DEPENDABOT_CRED_TOKEN || params.credentialsToken

    // Validate jobToken and credentialsToken
    if (!jobToken) {
      const errorMessage = 'Github Dependabot job token is not set'
      botSay(`finished: ${errorMessage}`)
      core.setFailed(errorMessage)
      return
    }
    if (!credentialsToken) {
      const errorMessage = 'Github Dependabot credentials token is not set'
      botSay(`finished: ${errorMessage}`)
      core.setFailed(errorMessage)
      return
    }

    jobId = params.jobId
    core.setSecret(jobToken)
    core.setSecret(credentialsToken)

    const client = new httpClient.HttpClient('github/dependabot-action')
    const apiClient = new ApiClient(client, params, jobToken, credentialsToken)

    core.info('Fetching job details')

    // If we fail to succeed in fetching the job details, we cannot be sure the job has entered a 'processing' state,
    // so we do not try attempt to report back an exception if this fails and instead rely on the workflow run
    // webhook as it anticipates scenarios where jobs have failed while 'enqueued'.
    const details = await apiClient.getJobDetails()

    // The dynamic workflow can specify which updater image to use. If it doesn't, fall back to the pinned version.
    let updaterImage =
      params.updaterImage || updaterImageName(details['package-manager'])
    let proxyImage = PROXY_IMAGE_NAME

    if (!updaterImage) {
      await failJob(
        apiClient,
        'Error fetching updater images',
        new Error(
          `No updater image is configured for package manager '${details['package-manager']}' in this action revision`
        ),
        DependabotErrorType.Image
      )
      return
    }

    // The sendMetrics function is used to send metrics to the API client.
    // It uses the package manager as a tag to identify the metric.
    const sendMetricsWithPackageManager: MetricReporter = async (
      name,
      metricType,
      value,
      additionalTags = {}
    ) => {
      try {
        await apiClient.sendMetrics(name, metricType, value, {
          package_manager: details['package-manager'],
          ...additionalTags
        })
      } catch (error) {
        core.warning(
          `Metric sending failed for ${name}: ${(error as Error).message}`
        )
      }
    }

    try {
      const credentials = (await apiClient.getCredentials()) || []
      const registryCredentials = credentialsFromEnv()

      credentials.push(...registryCredentials)

      const packagesCred = getPackagesCredential(details, context.actor)
      if (packagesCred !== null) {
        core.info('Adding GitHub Packages credential')
        credentials.push(packagesCred)
      }

      if (!(await checkDockerVersion(apiClient))) {
        return
      }

      core.startGroup('Pulling updater images')
      let imagesPulled = false
      let pullError: Error = new Error('No image source was configured')
      const experiments =
        (details?.experiments as {[key: string]: boolean}) || {}

      if (experiments[FEATURE_DISABLE_GHCR_PULL] !== true) {
        try {
          // Using sendMetricsWithPackageManager wrapper to inject package manager tag to
          // avoid passing additional parameters to ImageService.pull method
          await ImageService.pull(updaterImage, sendMetricsWithPackageManager)
          await ImageService.pull(proxyImage, sendMetricsWithPackageManager)
          imagesPulled = true
        } catch (error: unknown) {
          if (error instanceof Error) {
            pullError = error
          }
        }
      }

      if (!imagesPulled && experiments[FEATURE_PULL_FROM_AZURE]) {
        core.warning('Primary image pull failed, attempting fallback')
        updaterImage = `${FALLBACK_CONTAINER_REGISTRY}/${updaterImage}`
        proxyImage = `${FALLBACK_CONTAINER_REGISTRY}/${proxyImage}`
        try {
          await ImageService.pull(updaterImage, sendMetricsWithPackageManager)
          await ImageService.pull(proxyImage, sendMetricsWithPackageManager)
          imagesPulled = true
        } catch (error: unknown) {
          if (error instanceof Error) {
            pullError = error
          }
        }
      }

      if (!imagesPulled) {
        await failJob(
          apiClient,
          'Error fetching updater images',
          pullError,
          DependabotErrorType.Image
        )
        return
      }

      core.endGroup()

      try {
        core.info('Starting update process')

        const updater = new Updater(
          updaterImage,
          proxyImage,
          apiClient,
          details,
          credentials
        )

        await updater.runUpdater()
      } catch (error: unknown) {
        if (error instanceof Error) {
          await failJob(
            apiClient,
            'Dependabot encountered an error performing the update',
            error,
            DependabotErrorType.UpdateRun
          )
          return
        }
      }
      botSay('finished')
    } catch (error: unknown) {
      if (error instanceof CredentialFetchingError) {
        await failJob(
          apiClient,
          'Dependabot was unable to retrieve job credentials',
          error,
          DependabotErrorType.UpdateRun
        )
      } else if (error instanceof Error) {
        await failJob(
          apiClient,
          'Dependabot was unable to start the update',
          error
        )
      }

      return
    }
  } catch (error: unknown) {
    if (error instanceof Error) {
      // If we've reached this point, we do not have a viable
      // API client to report back to Dependabot API.
      //
      // We output the raw error in the Action logs and defer
      // to workflow_run monitoring to detect the job failure.
      setFailed('Dependabot encountered an unexpected problem', error)
      botSay('finished: unexpected error')
    }
  }
}

export function getPackagesCredential(
  jobDetails: JobDetails,
  actor: string
): Credential | null {
  const experiments =
    (jobDetails?.experiments as {[key: string]: boolean}) || {}
  const experimentName = 'automatic_github_packages_auth'
  const alternateExperimentName = experimentName.replace(/_/g, '-')
  const autoAuthWithPackages =
    experiments[experimentName] ?? experiments[alternateExperimentName] ?? false
  if (!autoAuthWithPackages) {
    return null
  }

  const githubToken = process.env.GITHUB_TOKEN
  if (!githubToken) {
    core.warning(
      'GITHUB_TOKEN is not set; cannot create GitHub Packages credential'
    )
    return null
  }

  core.setSecret(githubToken)

  let credential: Credential | null = null
  switch (jobDetails['package-manager']) {
    case 'bundler':
      credential = getRubyGemsPackagesCredential(jobDetails, actor, githubToken)
      break
    case 'docker':
    case 'docker_compose':
    case 'devcontainers':
      credential = getDockerPackagesCredential(jobDetails, actor, githubToken)
      break
    case 'maven':
    case 'gradle':
      credential = getMavenPackagesCredential(jobDetails, actor, githubToken)
      break
    case 'bun':
    case 'npm_and_yarn':
      credential = getNpmPackagesCredential(jobDetails, actor, githubToken)
      break
    case 'nuget':
      credential = getNuGetPackagesCredential(jobDetails, actor, githubToken)
      break
  }

  if (credential !== null) {
    credential['proxy-only'] = true
  }

  return credential
}

function hasCredentialForHost(
  jobDetails: JobDetails,
  type: string,
  host: string
): boolean {
  return jobDetails['credentials-metadata'].some(credential => {
    if (credential.type !== type) {
      return false
    }

    if (
      credential.host !== undefined &&
      credential.host.toLowerCase() !== host
    ) {
      return false
    }

    const locations = [credential.url, credential.registry].filter(
      (value): value is string => value !== undefined
    )

    return (
      (credential.host !== undefined || locations.length > 0) &&
      locations.every(value => isHostWideCredentialLocation(value, host))
    )
  })
}

function isHostWideCredentialLocation(
  value: string | undefined,
  host: string
): boolean {
  if (!value) {
    return false
  }

  // Inspect the raw value so URL normalization cannot hide dot segments or
  // non-canonical ports that the proxy would reject.
  const match = value.match(/^(?:https:\/\/)?([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i)
  if (!match) {
    return false
  }

  const authority = match[1].toLowerCase()
  const path = match[2] ?? ''
  return (
    (authority === host || authority === `${host}:443`) &&
    path.replace(/\/+$/, '') === ''
  )
}

function getPackagesHost(
  registry: 'rubygems' | 'containers' | 'npm' | 'nuget'
): string {
  const tenant = process.env.GITHUB_SERVER_URL?.match(
    /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)(?::443)?\/?$/i
  )
  if (tenant) {
    return `${registry}.${tenant[1].toLowerCase()}`
  }

  return registry === 'containers' ? 'ghcr.io' : `${registry}.pkg.github.com`
}

function getRubyGemsPackagesCredential(
  jobDetails: JobDetails,
  actor: string,
  githubToken: string
): Credential | null {
  const host = getPackagesHost('rubygems')
  if (hasCredentialForHost(jobDetails, 'rubygems_server', host)) {
    return null
  }

  // proxy expects `host` and `token` fields
  return {
    type: 'rubygems_server',
    host,
    token: `${actor}:${githubToken}`
  }
}

function getDockerPackagesCredential(
  jobDetails: JobDetails,
  actor: string,
  githubToken: string
): Credential | null {
  const registry = getPackagesHost('containers')
  if (hasCredentialForHost(jobDetails, 'docker_registry', registry)) {
    return null
  }

  // proxy expects `registry`, `username`, and `password` fields
  return {
    type: 'docker_registry',
    registry,
    username: actor,
    password: githubToken
  }
}

function getMavenPackagesCredential(
  jobDetails: JobDetails,
  actor: string,
  githubToken: string
): Credential | null {
  const host = 'maven.pkg.github.com'
  if (hasCredentialForHost(jobDetails, 'maven_repository', host)) {
    return null
  }

  // proxy expects `host`, `username`, and `password` fields
  return {
    type: 'maven_repository',
    host,
    username: actor,
    password: githubToken
  }
}

function getNpmPackagesCredential(
  jobDetails: JobDetails,
  actor: string,
  githubToken: string
): Credential | null {
  const registry = getPackagesHost('npm')
  if (hasCredentialForHost(jobDetails, 'npm_registry', registry)) {
    return null
  }

  // proxy expects `registry` and `token` fields
  return {
    type: 'npm_registry',
    registry,
    token: `${actor}:${githubToken}`
  }
}

function getNuGetPackagesCredential(
  jobDetails: JobDetails,
  actor: string,
  githubToken: string
): Credential | null {
  const host = getPackagesHost('nuget')
  if (hasCredentialForHost(jobDetails, 'nuget_feed', host)) {
    return null
  }

  // proxy expects `host` and allows either `token` or `username` and `password` fields
  return {
    type: 'nuget_feed',
    host,
    username: actor,
    password: githubToken
  }
}

async function failJob(
  apiClient: ApiClient,
  message: string,
  error: Error,
  errorType = DependabotErrorType.Unknown
): Promise<void> {
  await apiClient.reportJobError({
    'error-type': errorType,
    'error-details': {
      'action-error': error.message
    }
  })
  await apiClient.markJobAsProcessed()
  setFailed(message, error)
  botSay('finished: error reported to Dependabot')
}

/** Fails the job and returns false if the runner's Docker is older than the minimum supported version. */
async function checkDockerVersion(apiClient: ApiClient): Promise<boolean> {
  const info = await ImageService.getDockerVersion()
  if (!info || isDockerVersionSupported(info)) {
    return true
  }

  const detected = info.Version || `API ${info.ApiVersion}`
  await failJob(
    apiClient,
    'Unsupported Docker version',
    new Error(
      `Docker ${detected} detected. Dependabot requires Docker v23 or higher. ` +
        `Please upgrade Docker on this runner. See ${DOCKER_VERSION_CHANGELOG_URL}`
    ),
    DependabotErrorType.Image
  )
  return false
}

function botSay(message: string): void {
  core.info(`🤖 ~ ${message} ~`)
}

function setFailed(message: string, error: Error | null): void {
  if (jobId) {
    message = [message, error, dependabotJobHelp()].filter(Boolean).join('\n\n')
  }

  core.setFailed(message)
}

function dependabotJobHelp(): string | null {
  if (jobId) {
    return `For more information see: ${dependabotJobUrl(
      jobId
    )} (write access to the repository is required to view the log)`
  } else {
    return null
  }
}

function dependabotJobUrl(id: number): string {
  const url_parts = [
    process.env.GITHUB_SERVER_URL,
    process.env.GITHUB_REPOSITORY,
    'network/updates',
    id
  ]

  return url_parts.filter(Boolean).join('/')
}

export function credentialsFromEnv(): Credential[] {
  const registriesProxyStr = process.env.GITHUB_REGISTRIES_PROXY
  let credentialsStr: string
  if (registriesProxyStr !== undefined) {
    credentialsStr = Buffer.from(registriesProxyStr, 'base64').toString()
  } else {
    return []
  }

  let parsed: Credential[]

  try {
    parsed = JSON.parse(credentialsStr) as Credential[]
  } catch {
    // Don't log the error as it may contain sensitive information
    parsed = []
    botSay('Failed to parse GITHUB_REGISTRIES_PROXY environment variable')
  }

  const nonSecrets = [
    'type',
    'url',
    'username',
    'host',
    'replaces-base',
    'scope'
  ]
  for (const e of parsed) {
    // Mask credentials to reduce chance of accidental leakage in logs.
    for (const key of Object.keys(e)) {
      if (!nonSecrets.includes(key)) {
        core.setSecret((e as Record<string, unknown>)[key] as string)
      }
    }
  }

  return parsed
}

run(github.context)
