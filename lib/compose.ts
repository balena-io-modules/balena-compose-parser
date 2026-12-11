import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import * as path from 'path';

import type { ErrorLevel } from './errors';
import {
	ComposeError,
	ValidationError,
	SecondaryFileError,
	ArgumentError,
	ParseError,
	TimeoutError,
	ConfigError,
	ServiceError,
} from './errors';
import { validateContractLabels, createContractFromLabels } from './contracts';
import {
	usesNewComposeFields,
	usesSupervisorGatedFields,
	SUPERVISOR_GATED_MIN_VERSION,
	TMP_BIND_MOUNT_MIN_VERSION,
} from './legacy';
import type {
	Composition,
	Dict,
	Service,
	BuildConfig,
	Network,
	Volume,
	DevicesConfig,
	ServiceVolumeConfig,
	ImageDescriptor,
	ContractObject,
	ContractWithChildren,
} from './types';

const execFileAsync = promisify(execFile);

export interface ParseOptions {
	/**
	 * Treat the compose file as trusted, letting it read our environment and the
	 * files it names in `env_file`, `label_file`, `include` and `extends.file`.
	 *
	 * Off by default. A compose file can name any variable we hold, and any path we
	 * can read, and have either copied into the output. Only turn it on when the
	 * file came from whoever is running us.
	 */
	hostEnvironment?: boolean;

	/**
	 * Leave `${VAR}` references verbatim. Used by the builder, which re-parses a
	 * compose file the CLI has already interpolated.
	 */
	skipInterpolation?: boolean;
}

/**
 * Parse one or more compose files using compose-go, and return a normalized composition object
 * @param composeFilePaths - Path(s) to the compose file(s) to parse. Can be a single string or an array of strings.
 * @param options - See {@link ParseOptions}
 * @returns Normalized composition object
 */
export async function parse(
	composeFilePaths: string | string[],
	options: ParseOptions = {},
): Promise<Composition> {
	const { hostEnvironment = false, skipInterpolation = false } = options;
	// Normalize input to always be an array
	const filePaths = Array.isArray(composeFilePaths)
		? composeFilePaths
		: [composeFilePaths];

	// Validate that at least one file path is provided
	if (filePaths.length === 0) {
		throw new ArgumentError('At least one compose file path must be provided');
	}

	// Use a random UUID as the project name so it's easy to remove later,
	// as balena doesn't use the project name, but compose-go injects it in several places.
	const projectName = randomUUID();

	// Build args with -f flags for each file. Use execFile to avoid shell
	// quoting issues when the binary path or compose file paths contain spaces
	const args = [
		...filePaths.flatMap((filePath) => ['-f', filePath]),
		...(skipInterpolation ? ['--skip-interpolation'] : []),
		...(hostEnvironment ? ['--host-env'] : []),
		projectName,
	];

	const binaryName =
		process.platform === 'win32'
			? 'balena-compose-parser.exe'
			: 'balena-compose-parser';
	const binaryPath = path.join(__dirname, '..', 'bin', binaryName);
	const result = await execFileAsync(binaryPath, args, {
		// Withhold it here too.
		env: hostEnvironment ? process.env : {},
	}).catch((e) => {
		// If exec error has stdout/stderr, handle them later; otherwise throw immediately
		if (e.stdout !== undefined && e.stderr !== undefined) {
			return e;
		}
		throw e;
	});

	const { stdout, stderr } = result;

	if (stderr) {
		// Compose-go logs warnings to stderr, and we don't need to throw for those. Just ignore them for now.
		// TODO: Revisit ignoring warnings once we achieve maximum compose spec v2 support
		const errorsOrWarnings = toComposeError(stderr);
		const errors = errorsOrWarnings.filter((e: ComposeError) =>
			['error', 'fatal', 'panic'].includes(e.level),
		);
		// Only throw the first error
		if (errors.length > 0) {
			throw errors[0];
		}
	}

	// Parse the stdout directly as the composition data
	const parsedResult = JSON.parse(stdout) as Dict<any>;

	// Normalize raw composition into a balena-acceptable composition
	// Use the first file path as the base for relative path calculations
	return normalize(parsedResult, filePaths[0]);
}

// The binary names the error it hit. Build the matching class, so a consumer can
// check with instanceof and not just by name.
function toError(
	message: string,
	level: string,
	name?: string,
	field?: string,
): ComposeError {
	switch (name) {
		case 'ValidationError':
			return new ValidationError(message);
		case 'SecondaryFileError':
			// The binary always names the field for this one. Without it there is
			// nothing to point at, so fall back to what it was reported as before.
			return field != null
				? new SecondaryFileError(message, field)
				: new ValidationError(message);
		case 'ArgumentError':
			return new ArgumentError(message);
		case 'ParseError':
			return new ParseError(message);
		case 'TimeoutError':
			return new TimeoutError(message);
		case 'ConfigError':
			return new ConfigError(message);
		default:
			return new ComposeError(message, level as ErrorLevel, name);
	}
}

/**
 * Convert stderr output from compose-go into a list of ComposeError objects
 * @param stderr - stderr string output from compose-go
 * @returns List of ComposeErrors
 */
function toComposeError(stderr: string): ComposeError[] {
	const errors: ComposeError[] = [];
	const lines = stderr.split('\n').filter((line) => line.trim() !== '');
	lines.forEach((line) => {
		try {
			const parsed = JSON.parse(line);

			// Both our custom error format and logrus JSON format have 'message' field
			if (parsed.message) {
				errors.push(
					toError(
						parsed.message,
						parsed.level ?? 'error',
						parsed.name,
						parsed.field,
					),
				);
			}
		} catch {
			// If JSON parsing fails, warn and skip this line
			console.warn(`Could not parse stderr line as JSON: ${line}`);
		}
	});
	return errors;
}

function normalize(
	rawComposition: Dict<any>,
	composeFilePath: string,
): Composition {
	const composition: Composition = {
		services: {},
	};

	// Balena doesn't make use of the project name, but it's injected into the
	// names of networks and volumes by compose-go, so must be removed without rejecting.
	removeProjectName(rawComposition);

	// compose-go adds an implicit `default` network, which balena re-derives anyway.
	removeImplicitDefaultNetwork(rawComposition);

	// Reject top-level secrets & configs
	if (rawComposition.secrets || rawComposition.configs) {
		throw new ValidationError(
			'Top-level secrets and/or configs are not supported',
		);
	}

	if (rawComposition.services) {
		for (const [serviceName, service] of Object.entries(
			rawComposition.services,
		)) {
			composition.services[serviceName] = normalizeService(
				service as Dict<any>,
				composeFilePath,
				serviceName,
			);
		}
	}

	if (rawComposition.networks) {
		composition.networks = {};
		for (const [networkName, network] of Object.entries(
			rawComposition.networks,
		)) {
			composition.networks[networkName] = normalizeNetwork(
				network as Dict<any>,
			);
		}
	}

	if (rawComposition.volumes) {
		composition.volumes = {};
		for (const [volumeName, volume] of Object.entries(rawComposition.volumes)) {
			composition.volumes[volumeName] = normalizeVolume(volume as Dict<any>);
		}
	}

	return composition;
}

/**
 * Remove the `default` network compose-go adds, along with the references to it.
 * The Supervisor and helios both attach services without a `networks` key to `default`
 * and create the network themselves, so carrying it here is redundant. Entries with
 * config of their own are left alone.
 * @param composition - Composition object to remove the default network from
 */
function removeImplicitDefaultNetwork(composition: Dict<any>) {
	const services: Dict<any> = composition.services ?? {};

	// A configured `default` network must keep the services attached to it
	if (
		composition.networks?.default != null &&
		!isUnconfigured(composition.networks.default)
	) {
		return;
	}

	for (const service of Object.values(services)) {
		// compose-go only injects into a service with no networks, so `default` alongside
		// others was asked for
		if (
			service.networks == null ||
			Object.keys(service.networks).length !== 1 ||
			!('default' in service.networks) ||
			!isUnconfigured(service.networks.default)
		) {
			continue;
		}
		delete service.networks;
	}

	// compose-go only introduces the top-level `default` if a service references it
	const defaultInUse = Object.values(services).some(
		(service) => service.networks != null && 'default' in service.networks,
	);
	if (!defaultInUse && composition.networks != null) {
		delete composition.networks.default;
		if (Object.keys(composition.networks).length === 0) {
			delete composition.networks;
		}
	}
}

/**
 * Whether a network or service network reference carries no configuration of its own.
 * compose-go expands a bare network to an empty `ipam`, and a bare reference to null.
 * @param config - Network or service network reference to check
 */
function isUnconfigured(config: Dict<any> | null | undefined): boolean {
	return Object.entries(config ?? {}).every(
		([key, value]) =>
			key === 'ipam' && Object.keys((value as Dict<any>) ?? {}).length === 0,
	);
}

/**
 * Remove project name based on top-level `name` key, and any nested values that
 * contain the project name. compose-go injects the project name into the composition
 * in network.name and volume.name which aren't used by balena
 * as the Supervisor uses its own naming scheme for networks and volumes.
 * @param obj - Composition object to remove name from
 */
function removeProjectName(obj: Dict<any>) {
	if (obj.name) {
		delete obj.name;
	}

	if (obj.networks) {
		for (const [, network] of Object.entries(obj.networks)) {
			removeProjectName(network as Dict<any>);
		}
	}

	if (obj.volumes) {
		for (const [, volume] of Object.entries(obj.volumes)) {
			removeProjectName(volume as Dict<any>);
		}
	}
}

// attach, post_start, pre_stop and volumes_from are not supported by any
// Supervisor, including helios. Their behaviour needs further shaping before
// they can move off this list.
export const SERVICE_CONFIG_DENY_LIST = [
	'attach',
	'blkio_config',
	'configs',
	'cpu_count',
	'cpu_percent',
	'cpu_period',
	// 'cpu_quota', // TODO: Currently supported, but should remove support as kernel 6.6+ does not use CFS which this configures
	'credential_spec',
	'deploy',
	'develop',
	'external_links',
	'gpus',
	'isolation',
	'links',
	'logging',
	'mem_swappiness',
	'memswap_limit',
	'models',
	'oom_kill_disable',
	'platform',
	'post_start',
	'pre_stop',
	'provider',
	'pull_policy',
	'scale',
	'secrets',
	'stdin_open',
	'storage_opt',
	'volumes_from',
];

const OOM_SCORE_ADJ_WARN_THRESHOLD = -900;

const PROFILE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

const bindMountByLabel: Array<[string, string[]]> = [
	['io.balena.features.balena-socket', ['/var/run/docker.sock']],
	['io.balena.features.balena-socket', ['/var/run/balena-engine.sock']],
	['io.balena.features.dbus', ['/run/dbus']],
	['io.balena.features.sysfs', ['/sys']],
	['io.balena.features.procfs', ['/proc']],
	['io.balena.features.kernel-modules', ['/lib/modules']],
	['io.balena.features.firmware', ['/lib/firmware']],
	[
		'io.balena.features.journal-logs',
		['/var/log/journal', '/run/log/journal', '/etc/machine-id'],
	],
];

const allowedBindMounts = bindMountByLabel.flatMap(
	([_, appliedBindMounts]) => appliedBindMounts,
);

function normalizeService(
	rawService: Dict<any>,
	composeFilePath: string,
	serviceName: string,
): Service {
	const service: Service = { ...rawService };

	// Reject if unsupported fields are present
	for (const field of SERVICE_CONFIG_DENY_LIST) {
		if (field in service) {
			throw new ServiceError(`service.${field} is not allowed`, serviceName);
		}
	}

	if (service.profiles != null) {
		for (const profile of service.profiles) {
			if (!PROFILE_NAME_REGEX.test(profile)) {
				throw new ServiceError(
					`service.profiles "${profile}" is not a valid profile name`,
					serviceName,
				);
			}
		}
	}

	if (rawService.build) {
		service.build = normalizeServiceBuild(
			rawService.build,
			composeFilePath,
			serviceName,
		);
	}

	// Warn if io.balena.private namespace is used for labels
	if (service.labels) {
		validateLabels(service.labels);
	}

	// Reject network_mode:container:${containerId} as we don't support this
	if (service.network_mode?.match(/^container:.*$/)) {
		throw new ServiceError(
			'service.network_mode container:${containerId} is not allowed',
			serviceName,
		);
	}

	// Reject pid:container:${containerId} as we don't support this
	if (service.pid?.match(/^container:.*$/)) {
		throw new ServiceError(
			'service.pid container:${containerId} is not allowed',
			serviceName,
		);
	}

	// Reject all security_opt settings except no-new-privileges, unconfined apparmor/seccomp.
	// compose-go preserves the original separator, which can be `:` or `=`, so accept both.
	// Note: `systempaths=unconfined` is intentionally not allowed, as balenaEngine
	// does not handle it in parseSecurityOpt and rejects container creation.
	const allowedSecurityOpts = [
		/^no-new-privileges([:=].*)?$/,
		/^apparmor[:=]unconfined$/,
		/^seccomp[:=]unconfined$/,
	];
	if (
		service.security_opt?.some(
			(opt) => !allowedSecurityOpts.some((re) => re.test(opt)),
		)
	) {
		throw new ServiceError(
			'Only no-new-privileges and unconfined apparmor and seccomp are allowed for service.security_opt',
			serviceName,
		);
	}

	// Normalize the security_opt separator to `=`. Moby and balenaEngine parse
	// `key=value`, and treat `key:value` as accepted but deprecated.
	if (service.security_opt) {
		service.security_opt = service.security_opt.map((opt) =>
			opt.replace(':', '='),
		);
	}

	// Reject service.ipc which references service:${serviceName} as Supervisor doesn't support this yet
	if (
		typeof service.ipc === 'string' &&
		service.ipc.trim().startsWith('service:')
	) {
		throw new ServiceError(
			'service.ipc which references service:${serviceName} is not supported',
			serviceName,
		);
	}

	// Reject service.network.link_local_ips as Supervisor doesn't support this yet
	// Reject service.network.interface_name as no Supervisor, including helios, supports it
	if (service.networks) {
		for (const [, network] of Object.entries(service.networks)) {
			if (network?.link_local_ips) {
				throw new ServiceError(
					'service.network.link_local_ips is not supported',
					serviceName,
				);
			}
			if (network?.interface_name) {
				throw new ServiceError(
					'service.network.interface_name is not allowed',
					serviceName,
				);
			}
		}
	}

	// Reject negative pids_limit as Supervisor doesn't support this yet
	if (service.pids_limit && service.pids_limit < 0) {
		throw new ServiceError(
			'negative service.pids_limit is not supported',
			serviceName,
		);
	}

	// Reject newly supported compose fields until a Supervisor that supports them
	// is in production. See lib/legacy.ts.
	if (usesNewComposeFields(service)) {
		throw new ServiceError(
			'service uses compose fields that no Supervisor supports yet',
			serviceName,
		);
	}

	// Remove null entrypoint
	/// compose-go adds `entrypoint: null` if entrypoint is unspecified.
	/// In docker-compose, this means that the default entrypoint from the image is used, but in
	/// balena, it overrides any ENTRYPOINT directive in the Dockerfile.
	/// See: https://docs.docker.com/reference/compose-file/services/#entrypoint
	if (service.entrypoint === null) {
		delete service.entrypoint;
	}

	// Convert long syntax ports to short syntax
	/// compose-go converts all port definitions to long syntax, however legacy Supervisors don't support this.
	/// TODO: Support this in Helios
	if (service.ports) {
		service.ports = longToShortSyntaxPorts(service.ports, serviceName);
	}

	// Convert long syntax depends_on to short syntax
	/// compose-go converts all depends_on definitions to long syntax, however legacy Supervisors don't support this.
	/// TODO: Support this in Helios
	if (service.depends_on) {
		service.depends_on = longToShortSyntaxDependsOn(
			service.depends_on,
			serviceName,
		);
	}

	// Convert long syntax devices to short syntax
	/// compose-go converts all devices definitions to long syntax, however legacy Supervisors don't support this.
	/// TODO: Support this in Helios
	if (service.devices) {
		service.devices = longToShortSyntaxDevices(
			service.devices as DevicesConfig[],
			serviceName,
		);
	}

	if (service.volumes) {
		// At this point, service.volumes hasn't been converted to string[]
		// so it's safe to cast to ServiceVolumeConfig[], as compose-go converts
		// all volumes definitions to long syntax.
		const v = service.volumes as ServiceVolumeConfig[];

		// Convert allowed bind mounts to labels
		const labels = allowedBindMountsToLabels(v);

		if (labels.length > 0) {
			service.labels = {
				...service.labels,
				...Object.fromEntries(labels.map((label) => [label, '1'])),
			};
		}

		// Convert long syntax volumes to short syntax
		/// compose-go converts all volumes definitions to long syntax, however legacy Supervisors don't support this.
		/// TODO: Support this in Helios
		const { shortSyntaxVolumes, shortSyntaxTmpfs } = longToShortSyntaxVolumes(
			v,
			serviceName,
			path.resolve(path.dirname(composeFilePath)),
		);
		if (shortSyntaxVolumes.length > 0) {
			service.volumes = shortSyntaxVolumes;
		} else {
			delete service.volumes;
		}
		if (shortSyntaxTmpfs.length > 0) {
			service.tmpfs = [...(service.tmpfs ?? []), ...shortSyntaxTmpfs];
		}
	}

	// Add image as build tag if present
	if (service.image && service.build) {
		service.build.tags = [...(service.build.tags ?? []), service.image];
	}

	// Delete env_file, as compose-go adds env_file vars to service.environment
	delete service.env_file;

	// Coerce null/undefined env var values to empty string.
	// `KEY: null` is valid in the Compose spec, but the API
	// rejects null values for env vars, so we coerce to '' to match
	// @balena/compose parser behavior prior to integrating compose-parser.
	if (service.environment) {
		for (const [key, value] of Object.entries(service.environment)) {
			if (value == null) {
				service.environment[key] = '';
			}
		}
	}

	// compose-go normalizes extra_hosts to `host=ip`, but our Engine expects `host:ip`
	// as does latest Moby. Convert the separator back.
	if (service.extra_hosts) {
		service.extra_hosts = service.extra_hosts.map((entry) =>
			entry.replace('=', ':'),
		);
	}

	// Delete label_file, as compose-go adds label_file labels to service.labels
	delete service.label_file;

	// Warn that expose is informational only
	if (service.expose) {
		console.warn(
			'service.expose is informational only. Removing from the composition',
		);
		delete service.expose;
	}

	// Warn of risks of breaking device functionality with oom_score_adj <= OOM_SCORE_ADJ_WARN_THRESHOLD
	if (
		service.oom_score_adj &&
		service.oom_score_adj <= OOM_SCORE_ADJ_WARN_THRESHOLD
	) {
		console.warn(
			`service.oom_score_adj values under ${OOM_SCORE_ADJ_WARN_THRESHOLD} may break device functionality`,
		);
	}

	// 	Warn that container_name is not supported and remove it
	if (service.container_name) {
		console.warn(
			'service.container_name is not supported. Removing from the composition',
		);
		delete service.container_name;
	}

	return service;
}

export const BUILD_CONFIG_DENY_LIST = [
	'additional_contexts',
	'cache_to',
	'dockerfile_inline',
	'entitlements',
	'isolation',
	'network',
	'no_cache',
	'platforms',
	'privileged',
	'pull',
	'secrets',
	'ssh',
	'tags',
	'ulimits',
];

function normalizeServiceBuild(
	rawServiceBuild: Dict<any>,
	composeFilePath: string,
	serviceName: string,
): BuildConfig {
	const build: BuildConfig = { ...rawServiceBuild };

	// Reject if unsupported fields are present
	for (const field of BUILD_CONFIG_DENY_LIST) {
		if (field in build) {
			throw new ServiceError(
				`service.build.${field} is not allowed`,
				serviceName,
			);
		}
	}

	// Warn if io.balena.private namespace is used for labels
	if (build.labels) {
		validateLabels(build.labels);
	}

	// Convert absolute context paths to relative paths
	/// compose-go converts relative context to absolute, but the existing image build methods
	/// in balena-compose rely on relative paths.
	if (build.context) {
		/// Reject if remote context (ends with .git) as we don't currently support this
		if (build.context.endsWith('.git')) {
			throw new ServiceError(
				`service.build.context cannot be a remote context`,
				serviceName,
			);
		}

		build.context =
			path.relative(path.dirname(composeFilePath), build.context) || '.';
	}

	// compose-go normalizes extra_hosts to `host=ip`, but our Engine expects `host:ip`
	// as does latest Moby. Convert the separator back.
	if (build.extra_hosts) {
		build.extra_hosts = build.extra_hosts.map((entry) =>
			entry.replace('=', ':'),
		);
	}

	return build;
}

export const NAMESPACED_LABEL_ERROR_MESSAGE =
	'The "io.balena.private" namespace is reserved for Balena system labels.';
function validateLabels(labels: Dict<any>) {
	for (const name of Object.keys(labels)) {
		// Warn if io.balena.private label namespace
		if (name.startsWith('io.balena.private')) {
			console.warn(NAMESPACED_LABEL_ERROR_MESSAGE);
		}
	}

	// Validate contract labels
	validateContractLabels(labels);
}

function longToShortSyntaxPorts(
	ports: NonNullable<Service['ports']>,
	serviceName: string,
): string[] {
	const shortSyntaxPorts: string[] = [];
	const ignoredFields = ['name', 'app_protocol', 'mode'];

	for (const port of ports) {
		if (typeof port === 'string') {
			shortSyntaxPorts.push(port);
		} else if (typeof port === 'object') {
			// All long syntax configs are convertible to short syntax,
			// but some fields in long syntax are ignored if present:
			// - name: ignored as it doesn't serve a purpose in the service besides documentation
			// - app_protocol: ignored
			// - mode: ignored as we don't support Swarm features
			// See: https://docs.docker.com/reference/compose-file/services/#long-syntax-4
			for (const field of ignoredFields) {
				if (field in port) {
					console.warn(
						`service.ports.${field} is not supported. Removing from the composition`,
					);
					delete (port as any)[field];
				}
			}
			// The Supervisor cannot parse `127.0.0.1::80`
			if (port.host_ip && !port.published) {
				throw new ServiceError(
					'service.ports cannot set a host IP without a host port',
					serviceName,
				);
			}
			// An IPv6 address is left unbracketed (`::1:6001:6001`), which is the
			// only form the Supervisor accepts; serialize() adds the brackets that
			// compose-go needs.
			shortSyntaxPorts.push(
				(port.host_ip ? `${port.host_ip}:` : '') +
					(port.published ? `${port.published}:` : '') +
					`${port.target}` +
					// Only include protocol if it's not default (not TCP)
					(port.protocol && port.protocol !== 'tcp' ? `/${port.protocol}` : ''),
			);
		}
	}

	return shortSyntaxPorts;
}

function longToShortSyntaxDependsOn(
	dependsOn: NonNullable<Service['depends_on']>,
	serviceName: string,
): string[] {
	const shortSyntaxDependsOn: string[] = [];

	for (const [dependentServiceName, dependsOnConfig] of Object.entries(
		dependsOn,
	)) {
		// Some dependsOnConfigs are not convertible to short syntax, and may define a different depends_on behavior
		// than the short syntax default. We don't support long syntax depends_on in legacy Supervisors, so warn for now
		// and convert to short syntax although the dependency behavior is slightly different.
		// Short syntax depends_on is equivalent to long syntax condition: service_started and required: true
		if (
			dependsOnConfig.condition !== 'service_started' ||
			dependsOnConfig.required !== true
		) {
			throw new ServiceError(
				`Long syntax depends_on ${dependentServiceName}:${JSON.stringify(dependsOnConfig)} ` +
					`for service "${serviceName}" is not yet supported`,
				serviceName,
			);
		}

		// If required is false, the service is optional, so we don't need to express a dependency
		// TODO: Compose warns if service isn't started or available if required=false.
		//       Supervisor will need to warn once it supports long syntax depends_on.
		if (dependsOnConfig.required !== false) {
			shortSyntaxDependsOn.push(dependentServiceName);
		}
	}

	return shortSyntaxDependsOn;
}

function longToShortSyntaxDevices(
	devices: NonNullable<DevicesConfig[]>,
	serviceName: string,
): string[] {
	const shortSyntaxDevices: string[] = [];
	const CDIRegex = new RegExp('^(?!/)');

	for (const deviceConfig of devices) {
		// Reject if CDI syntax is used, we don't intend to support this
		if (
			CDIRegex.test(deviceConfig.source) ||
			CDIRegex.test(deviceConfig.target)
		) {
			throw new ServiceError(
				`devices config with CDI syntax is not allowed`,
				serviceName,
			);
		}

		shortSyntaxDevices.push(
			`${deviceConfig.source}:${deviceConfig.target}:${deviceConfig.permissions}`,
		);
	}

	return shortSyntaxDevices;
}

function allowedBindMountsToLabels(volumes: ServiceVolumeConfig[]): string[] {
	const labels: string[] = [];
	bindMountByLabel.forEach(([label, appliedBindMounts]) => {
		// EVERY bind mount associated with the label must be present for the label to be applied,
		// except in the case of balena-engine label which only requires one of either bind mount
		if (
			appliedBindMounts.every((m) =>
				volumes.some((v) => v.source && v.source === m),
			)
		) {
			labels.push(label);
		}
	});
	return labels;
}

function longToShortSyntaxVolumes(
	volumes: ServiceVolumeConfig[],
	serviceName: string,
	projectDir: string,
): { shortSyntaxVolumes: string[]; shortSyntaxTmpfs: string[] } {
	const shortSyntaxVolumes: string[] = [];
	const shortSyntaxTmpfs: string[] = [];

	for (const v of volumes) {
		// Ignore allowed bind mounts as they're converted to labels separately
		if (v.source && allowedBindMounts.includes(v.source)) {
			continue;
		}

		// Bind mounts of host paths strictly under /tmp are supported by Supervisor >=19.2.0,
		// if they convert to short syntax with no loss: no `:` in the paths and no options
		// other than read_only. Short syntax sets bind.create_host_path, so allow only that.
		const source = path.posix.normalize(v.source ?? '');
		if (
			v.type === 'bind' &&
			/^\/tmp\/[^/]/.test(source) &&
			// compose-go makes relative sources absolute, so reject sources in the project directory
			/^\.\.(\/|$)/.test(path.posix.relative(projectDir, source)) &&
			!`${source}${v.target}`.includes(':') &&
			Object.keys(v).every((k) =>
				['type', 'source', 'target', 'read_only', 'bind'].includes(k),
			) &&
			(!v.bind || JSON.stringify(v.bind) === '{"create_host_path":true}')
		) {
			shortSyntaxVolumes.push(
				`${source}:${v.target}${v.read_only ? ':ro' : ''}`,
			);
			continue;
		}

		// Reject other volumes of type bind, image, npipe, or cluster
		if (['bind', 'image', 'npipe', 'cluster'].includes(v.type)) {
			throw new ServiceError(
				`service.volumes cannot be of type "${v.type}"`,
				serviceName,
			);
		}

		// Reject volumes if options are specified that can't be converted to short syntax
		const isLongSyntaxTmpfs =
			v.type === 'tmpfs' && v.tmpfs && Object.keys(v.tmpfs).length > 0;
		const isLongSyntaxVolume =
			v.type === 'volume' && v.volume && Object.keys(v.volume).length > 0;
		if (isLongSyntaxTmpfs || isLongSyntaxVolume) {
			throw new ServiceError(
				`long syntax service.volumes are not supported`,
				serviceName,
			);
		}

		if (v.type === 'volume' && (!v.source || !v.target)) {
			throw new ServiceError(
				`service.volumes ${JSON.stringify(v)} must specify source and target`,
				serviceName,
			);
		}

		if (v.type === 'volume') {
			shortSyntaxVolumes.push(
				`${v.source}:${v.target}${v.read_only ? ':ro' : ''}`,
			);
		} else if (v.type === 'tmpfs' && v.target) {
			shortSyntaxTmpfs.push(v.target);
		}
	}

	return { shortSyntaxVolumes, shortSyntaxTmpfs };
}

/**
 * Put the brackets back on an IPv6 host address in a short-syntax port, which
 * `longToShortSyntaxPorts` above leaves bare (`::1:6001:6001`) because that is
 * the only form the Supervisor accepts, while compose-go insists on
 * `[::1]:6001:6001`. The last two segments are always the host port and the
 * container port, so anything before them is the address. Kept next to the
 * formatter so that the two read the same grammar.
 */
export function bracketIpv6HostIp(port: unknown): unknown {
	if (typeof port !== 'string') {
		return port;
	}
	const match = /^(.+):([^:]*):([^:]+)$/.exec(port);
	if (match == null || !match[1].includes(':') || match[1].startsWith('[')) {
		return port;
	}
	return `[${match[1]}]:${match[2]}:${match[3]}`;
}

export const NETWORK_CONFIG_DENY_LIST = ['attachable', 'external'];

function normalizeNetwork(rawNetwork: Dict<any>): Network {
	const network: Network = { ...rawNetwork };

	// Reject if unsupported fields are present
	for (const field of NETWORK_CONFIG_DENY_LIST) {
		if (field in network) {
			throw new ValidationError(`network.${field} is not allowed`);
		}
	}

	// Reject if driver is not bridge
	if (network.driver && !['bridge', 'default'].includes(network.driver)) {
		throw new ValidationError(
			`Only "bridge" and "default" are supported for network.driver, got "${network.driver}"`,
		);
	}

	// Warn if `io.balena.private` namespace is used for labels
	if (network.labels) {
		validateLabels(network.labels);
	}

	// Reject network.ipam.config.aux_addresses as Supervisor doesn't support this yet
	if (network.ipam?.config?.some((config) => config.aux_addresses)) {
		throw new ValidationError(
			'network.ipam.config.aux_addresses is not supported',
		);
	}

	// Reject enable_ipv4 as it's not supported by Podman and not
	// useful without enable_ipv6 support (for ipv6-only networks)
	if (network.enable_ipv4 != null) {
		throw new ValidationError('enable_ipv4 is not supported');
	}
	// Reject enable_ipv6 as Engine doesn't support this yet
	if (network.enable_ipv6) {
		throw new ValidationError('enable_ipv6 is not supported');
	}

	// Warn if com.docker.network.bridge.name driver_opts is present as it may interfere with device firewall
	if (network.driver_opts?.['com.docker.network.bridge.name']) {
		console.warn(
			'com.docker.network.bridge.name network.driver_opt may interfere with device firewall',
		);
	}

	return network;
}

export const VOLUME_CONFIG_DENY_LIST = ['external'];

function normalizeVolume(rawVolume: Dict<any>): Volume {
	const volume: Volume = { ...rawVolume };

	// Reject if non-local driver is used
	if (volume.driver && !['local', 'default'].includes(volume.driver)) {
		throw new ValidationError(
			`Only "local" and "default" are supported for volume.driver, got "${volume.driver}"`,
		);
	}

	// Reject if unsupported fields are present
	for (const field of VOLUME_CONFIG_DENY_LIST) {
		if (field in volume) {
			throw new ValidationError(`volume.${field} is not allowed`);
		}
	}

	// Warn	 if `io.balena.private` namespace is used for labels
	if (volume.labels) {
		validateLabels(volume.labels);
	}

	return volume;
}

/**
 * Transforms a normalized composition into a list of image descriptors
 * that can be used to pull or build a service image.
 */
export function toImageDescriptors(c: Composition): ImageDescriptor[] {
	return Object.entries(c.services).map(([name, service]) => {
		return createImageDescriptor(name, service);
	});
}

function addRequirement(
	contract: ContractWithChildren | null,
	serviceName: string,
	requirement: ContractObject,
): ContractWithChildren {
	if (contract && 'requires' in contract) {
		(contract.requires as ContractWithChildren[]).push(requirement);
		return contract;
	}
	return {
		type: 'sw.container',
		slug: `contract-for-${serviceName}`,
		requires: [requirement],
	};
}

function createImageDescriptor(
	serviceName: string,
	service: Service,
): ImageDescriptor {
	let contract = createContractFromLabels(serviceName, service.labels);

	// TODO: Re-enable once a Supervisor supporting the new compose fields is in
	// production, and drop the rejection in normalizeService.
	// If the service uses newly supported compose fields, add a sw.spec/compose
	// contract requirement so that legacy Supervisors can reject the composition.
	// Version 2 corresponds to Compose Spec v2: https://docs.docker.com/reference/compose-file/
	// if (usesNewComposeFields(service)) {
	// 	console.warn(
	// 		`Service "${serviceName}" uses compose fields that may not be supported on legacy Supervisor versions`,
	// 	);
	// 	contract = addRequirement(contract, serviceName, {
	// 		type: 'sw.spec',
	// 		slug: 'compose',
	// 		version: '>=2',
	// 	});
	// }

	// Add one sw.supervisor requirement only: the gated fields need the later version
	const usesTmpBind = (service.volumes as string[])?.some((v) =>
		v.startsWith('/tmp/'),
	);
	if (usesTmpBind) {
		console.warn(
			`Service "${serviceName}" bind mounts a host path under /tmp, which requires Supervisor ${TMP_BIND_MOUNT_MIN_VERSION}`,
		);
	}
	if (usesSupervisorGatedFields(service) || usesTmpBind) {
		contract = addRequirement(contract, serviceName, {
			type: 'sw.supervisor',
			version: usesSupervisorGatedFields(service)
				? SUPERVISOR_GATED_MIN_VERSION
				: TMP_BIND_MOUNT_MIN_VERSION,
		});
	}

	if (service.image && !service.build) {
		return {
			serviceName,
			image: service.image,
			...(contract && { contract }),
		};
	}
	const build = service.build!;
	return {
		serviceName,
		image: build,
		...(contract && { contract }),
	};
}
