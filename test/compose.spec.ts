import { expect } from 'chai';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { SinonStub } from 'sinon';
import { stub } from 'sinon';
import {
	parse,
	toImageDescriptors,
	BUILD_CONFIG_DENY_LIST,
	SERVICE_CONFIG_DENY_LIST,
	NETWORK_CONFIG_DENY_LIST,
	VOLUME_CONFIG_DENY_LIST,
	NAMESPACED_LABEL_ERROR_MESSAGE,
} from '../lib/compose';
import { ComposeError, ServiceError, ValidationError } from '../lib/errors';
import { withEnv } from './helpers';

describe('compose-go parsing & validation', () => {
	describe('basic parsing', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should parse a simple compose file', async () => {
			const composition = await parse('test/fixtures/simple.yml');
			expect(composition).to.deep.equal({
				services: {
					web: {
						image: 'nginx:latest',
						command: ['nginx', '-g', 'daemon off;'],
						ports: ['80:80'],
						networks: {
							'my-network': null,
						},
						volumes: ['my-volume:/var/www/html'],
					},
				},
				networks: {
					'my-network': {
						ipam: {},
					},
				},
				volumes: {
					'my-volume': {},
				},
			});
		});

		it('should parse a more complex compose file', async () => {
			const composition = await parse('test/fixtures/complex.yml', {
				hostEnvironment: true,
			});
			expect(composition).to.deep.equal({
				services: {
					s1: {
						build: {
							context: 's1',
							dockerfile: 'Dockerfile',
						},
						command: null,
						ports: ['80:5000'],
						depends_on: ['s3'],
						environment: {
							SOME_VAR: 'some=value',
							ENV_ONE: 'val_one',
						},
					},
					s2: {
						build: {
							context: 's2',
							target: 'stage1',
							dockerfile: 'Dockerfile',
						},
						command: null,
						depends_on: ['s1', 's3'],
						privileged: true,
						environment: {
							SOME_VAR: 'some value',
							ENV_ONE: 'val_one',
							ENV_TWO: 'val_two',
							ENV_THREE: 'val_three',
						},
						extra_hosts: ['foo:127.0.0.1'],
						volumes: ['v2:/v2:ro'],
					},
					s3: {
						image: 'some/image',
						command: null,
						ports: ['1000', '1001:1002', '1003:1004'],
						extra_hosts: ['bar:8.8.8.8'],
						tmpfs: ['/tmp1', '/tmp2'],
						volumes: ['v1:/v1'],
					},
					s4: {
						image: 'some/image',
						command: null,
						labels: {
							'io.balena.features.balena-socket': '1',
							'io.balena.features.dbus': '1',
							'io.balena.features.sysfs': '1',
							'io.balena.features.procfs': '1',
							'io.balena.features.kernel-modules': '1',
							'io.balena.features.firmware': '1',
							'io.balena.features.journal-logs': '1',
						},
					},
				},
				networks: {
					n1: {
						ipam: {},
					},
					n2: {
						ipam: {},
					},
				},
				volumes: {
					v1: {},
					v2: {},
				},
			});
		});
	});

	describe('top-level field removal', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should remove project name and version from composition', async () => {
			const composition = await parse('test/fixtures/compose/name.yml');
			// `name` is not used by balena
			expect(composition.name).to.be.undefined;
			// `version` is deprecated
			expect(composition.version).to.be.undefined;
		});

		it('should reject top-level secrets', async () => {
			try {
				await parse('test/fixtures/compose/unsupported/secrets.yml');
				expect.fail('Expected compose parser to reject top-level secrets');
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Top-level secrets and/or configs are not supported',
				);
			}
		});

		it('should reject top-level configs', async () => {
			try {
				await parse('test/fixtures/compose/unsupported/configs.yml');
				expect.fail('Expected compose parser to reject top-level configs');
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Top-level secrets and/or configs are not supported',
				);
			}
		});
	});

	describe('services', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should normalize a service config with all supported fields, including fields with multiple allowed syntaxes', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/full.yml',
			);

			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				'service.expose is informational only. Removing from the composition',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						annotations: {
							'com.example.annotation': 'value',
						},
						// cgroup: 'host', // Newly supported, rejected until Supervisor support lands
						// cpu_rt_runtime: 100000, // Newly supported, rejected until Supervisor support lands
						// cpu_rt_period: 100000, // Newly supported, rejected until Supervisor support lands
						// cpus: 0.5, // Newly supported, rejected until Supervisor support lands
						cpuset: '0-2',
						depends_on: ['one'],
						// device_cgroup_rules: ['c 1:3 mr', 'a 7:* rmw'], // Newly supported, rejected until Supervisor support lands
						devices: ['/dev/sda:/dev/sda:rwm', '/dev/sdb:/dev/sdb:r'],
						dns: ['8.8.8.8'],
						dns_opt: ['use-vc', 'no-tld-query'],
						dns_search: ['balena.io', 'balenadev.io'],
						domainname: 'balenatest.io',
						entrypoint: ['/bin/sh', '-c', 'sleep infinity'],
						environment: {
							ENV_TEST: 'true',
						},
						extra_hosts: ['host1:127.0.0.1', 'host2:127.0.0.2'],
						group_add: ['mail', '1111'],
						healthcheck: {
							test: ['CMD', 'curl', '-f', 'http://localhost:8080'],
							interval: '30s',
							timeout: '10s',
							retries: 3,
							start_period: '40s',
							// start_interval: '10s', // Newly supported, rejected until Supervisor support lands
						},
						hostname: 'balena',
						init: true,
						// ipc: 'service:one', // Not yet supported by Supervisor
						labels: {
							'com.example.label': 'value',
							'com.example.label2': 'value2',
						},
						mac_address: '02:42:ac:11:00:02',
						mem_limit: '1073741824',
						mem_reservation: '536870912',
						pid: 'host',
						pids_limit: 50,
						privileged: true,
						read_only: true,
						runtime: 'runc',
						security_opt: ['no-new-privileges'],
						shm_size: '1073741824',
						stop_grace_period: '3s',
						stop_signal: 'SIGUSR1',
						sysctls: {
							'net.ipv4.ip_forward': '1',
							'kernel.msgmax': '65536',
						},
						tmpfs: ['/data:mode=755,uid=1009,gid=1009', '/run'],
						tty: true,
						ulimits: {
							noproc: 65535,
							nofile: {
								soft: 20000,
								hard: 40000,
							},
						},
						user: 'balena',
						userns_mode: 'host',
						// uts: 'host', // Newly supported, rejected until Supervisor support lands
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						annotations: {
							'com.example.annotation2': 'value2',
						},
						dns: ['8.8.8.8', '8.8.4.4'],
						entrypoint: [
							'php',
							'-d',
							'zend_extension=/usr/local/lib/php/extensions/no-debug-non-zts-20100525/xdebug.so',
							'-d',
							'memory_limit=-1',
							'vendor/bin/phpunit',
						],
						environment: {
							ENV_TEST_2: 'true',
						},
						extra_hosts: ['host3:127.0.0.3', 'host4:127.0.0.4'],
						ipc: 'shareable',
						labels: {
							'com.example.label3': 'value3',
							'com.example.label4': 'value4',
						},
						// pids_limit: -1, // Not yet supported by Supervisor
						shm_size: '1073741824',
						sysctls: {
							'net.ipv4.ip_forward': '1',
							'kernel.msgmax': '65536',
						},
					},
				},
			});
		});

		it('should reject forbidden service config fields', async () => {
			for (const field of SERVICE_CONFIG_DENY_LIST) {
				try {
					await parse(
						`test/fixtures/compose/services/unsupported/${field}.yml`,
					);
					expect.fail(`Expected compose parser to reject service.${field}`);
				} catch (error) {
					// Top-level secrets and configs are rejected earlier so have a different error message
					if (['secrets', 'configs'].includes(field)) {
						expect(error).to.be.instanceOf(ComposeError);
						expect(error).to.have.property(
							'message',
							'Top-level secrets and/or configs are not supported',
						);
					} else {
						expect(error).to.be.instanceOf(ServiceError);
						expect(error).to.have.property(
							'message',
							`service.${field} is not allowed`,
						);
						expect(error).to.have.property('serviceName', 'main');
					}
				}
			}
		});

		it('should warn when io.balena.private namespace is used in labels', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/label_namespace.yml',
			);
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				NAMESPACED_LABEL_ERROR_MESSAGE,
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							'io.balena.private.foo': 'bar',
						},
					},
				},
			});
		});

		it('should error on long syntax depends_on config', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/depends_on_long_syntax.yml',
				);
				expect.fail(
					'Expected compose parser to error on long syntax depends_on config',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property(
					'message',
					'Long syntax depends_on db:{"condition":"service_healthy","restart":true,"required":true} for service "web" is not yet supported',
				);
				expect(error).to.have.property('serviceName', 'web');
			}
		});

		it('should reject devices config with CDI syntax', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/devices_cdi_syntax.yml',
				);
				expect.fail(
					'Expected compose parser to reject devices config with CDI syntax',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property(
					'message',
					'devices config with CDI syntax is not allowed',
				);
				expect(error).to.have.property('serviceName', 'main');
			}
		});

		it('should read from env_file and combine with environment config in environment -> env_file resolution order', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/env_file.yml',
				{ hostEnvironment: true },
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						environment: {
							ENV: 'value',
							ENV_B: 'test',
							ENV_ONE: '1',
							ENV_TO_OVERRIDE: 'overridden',
							ENV_TWO: 'true',
							// These two vars are set in .env.a and .env.b, but them being unset in services.environment
							// overrides them as environment takes precedence over env_file
							UNSET_A: '',
							UNSET_B: '',
						},
					},
				},
			});
		});

		it('should coerce null/undefined environment values to empty string', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/null_env.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						environment: {
							EXPLICIT_VALUE: 'hello',
							EXPLICIT_EMPTY: '',
							NULL_DICT_FORM: '',
							UNDEFINED_FORM: '',
						},
					},
				},
			});
		});

		it('should merge services from extends config', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/extends.yml',
				{ hostEnvironment: true },
			);
			expect(composition).to.deep.equal({
				services: {
					common: {
						image: 'busybox',
						environment: {
							PORT: '80',
							TZ: 'utc',
						},
						command: null,
					},
					cli: {
						image: 'busybox',
						environment: {
							PORT: '8080',
							TZ: 'utc',
						},
						command: null,
					},
					web: {
						image: 'nginx:latest',
						environment: {
							ENV_TEST: 'overridden',
							ENV_TEST_2: 'true',
						},
						command: null,
					},
				},
			});
		});

		it('should error if extends references a nonexistent file', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/extends_nonexistent.yml',
					{
						hostEnvironment: true,
					},
				);
				expect.fail(
					'Expected compose parser to error if extends references a nonexistent file',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error)
					.to.have.property('message')
					.that.matches(
						/Failed to parse compose file: .*extends_nonexistent_file\.yml: no such file or directory/,
					);
			}
		});

		it.skip('should inject a service dependency if ipc:service:${serviceName} is defined', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/unsupported/ipc.yml',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						ipc: 'service:one',
						depends_on: ['one'],
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
					},
				},
			});
		});

		it('should accept service.ipc: host', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/ipc_host.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						ipc: 'host',
					},
				},
			});
		});

		it('should reject service.ipc which references service:${serviceName}', async () => {
			try {
				await parse('test/fixtures/compose/services/unsupported/ipc.yml');
				expect.fail(
					'Expected compose parser to reject service.ipc which references service:${serviceName}',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.ipc which references service:${serviceName} is not supported',
				);
			}
		});

		it('should read from label_file and combine with labels config in labels -> label_file resolution order', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/label_file.yml',
				{ hostEnvironment: true },
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							'io.balena.label': 'overridden',
							'io.balena.test.a': 'true',
							'io.balena.test.b': 'true',
						},
					},
				},
			});
		});

		it('should inject a service dependency if network_mode:service:${serviceName} is defined', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/network_mode.yml',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						network_mode: 'host',
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						network_mode: 'none',
					},
					two: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						network_mode: 'service:main',
						depends_on: ['main'],
					},
				},
			});
		});

		it('should reject network_mode:container:${containerId}', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/network_mode_container.yml',
				);
				expect.fail(
					'Expected compose parser to reject network_mode:container:${containerId}',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.network_mode container:${containerId} is not allowed',
				);
			}
		});

		it('should normalize networks config', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/networks.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						networks: {
							net: null,
						},
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						networks: {
							net: {
								aliases: ['net1'],
								ipv4_address: '10.0.0.2',
								// ipv6_address: '2001:db8::2', // Newly supported, rejected until Supervisor support lands
								// link_local_ips: ['169.254.1.2', '169.254.1.3'], // Not yet supported by Supervisor
								// mac_address: '02:42:ac:11:00:02', // Newly supported, rejected until Supervisor support lands
								// driver_opts: { // Newly supported, rejected until Supervisor support lands
								// foo: 'bar',
								// baz: '1',
								// },
								// gw_priority: 1, // Newly supported, rejected until Supervisor support lands
								// priority: 2, // Newly supported, rejected until Supervisor support lands
							},
						},
					},
				},
				networks: {
					net: {
						driver: 'bridge',
						ipam: {
							config: [
								{
									subnet: '10.0.0.0/24',
									gateway: '10.0.0.1',
								},
								{
									subnet: '2001:db8::/64',
									gateway: '2001:db8::1',
								},
							],
						},
					},
				},
			});
		});

		it('should reject service.network.link_local_ips', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/network.link_local_ips.yml',
				);
				expect.fail('Expected compose parser to reject network.link_local_ips');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.network.link_local_ips is not supported',
				);
			}
		});

		it('should reject service.network.interface_name', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/network.interface_name.yml',
				);
				expect.fail('Expected compose parser to reject network.interface_name');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.network.interface_name is not allowed',
				);
			}
		});

		it('should reject negative pids_limit', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/pids_limit_negative.yml',
				);
				expect.fail('Expected compose parser to reject negative pids_limit');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'negative service.pids_limit is not supported',
				);
			}
		});

		it('should warn of oom_score_adj values under -900', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/oom_score_adj.yml',
			);
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				`service.oom_score_adj values under -900 may break device functionality`,
			);

			expect(composition).to.deep.equal({
				services: {
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						oom_score_adj: -900,
					},
					two: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						oom_score_adj: 1000,
					},
				},
			});
		});

		// TODO: Re-enable when newly supported fields are no longer rejected (see lib/legacy.ts)
		it.skip('should inject a service dependency if pid:service:${serviceName} is defined', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/unsupported/pid.yml',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						pid: 'service:one',
						depends_on: ['one'],
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
					},
					host: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						pid: 'host',
					},
				},
			});
		});

		it('should reject pid:container:${containerId}', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/pid_container.yml',
				);
				expect.fail(
					'Expected compose parser to reject pid:container:${containerId}',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.pid container:${containerId} is not allowed',
				);
			}
		});

		it('should normalize port definitions to short syntax', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/ports.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						ports: [
							'3000',
							'3001',
							'3002',
							'3003',
							'3004',
							'3005',
							'8000:8000',
							'9090:8080',
							'9091:8081',
							'49100:22',
							'8000-9000:80',
							'127.0.0.1:8001:8001',
							'127.0.0.1:5000:5000',
							'127.0.0.1:5001:5001',
							'127.0.0.1:5002:5002',
							'127.0.0.1:5003:5003',
							'127.0.0.1:5004:5004',
							'127.0.0.1:5005:5005',
							'127.0.0.1:5006:5006',
							'127.0.0.1:5007:5007',
							'127.0.0.1:5008:5008',
							'127.0.0.1:5009:5009',
							'127.0.0.1:5010:5010',
							'::1:6001:6001',
							'6060:6060/udp',
						],
					},
					long: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						ports: ['127.0.0.1:9090:9090', '127.0.0.2:9091:9091/udp'],
					},
				},
			});
		});

		it('should warn if ignored fields in service.ports are present and remove them', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/ports_ignored.yml',
			);
			expect(warnStub.callCount).to.equal(3);
			expect(warnStub.firstCall.args[0]).to.equal(
				'service.ports.name is not supported. Removing from the composition',
			);
			expect(warnStub.secondCall.args[0]).to.equal(
				'service.ports.app_protocol is not supported. Removing from the composition',
			);
			expect(warnStub.thirdCall.args[0]).to.equal(
				'service.ports.mode is not supported. Removing from the composition',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						ports: ['80:80'],
					},
				},
			});
		});

		it('should reject invalid ports', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/ports_invalid.yml',
				);
				expect.fail('Expected compose parser to reject invalid ports');
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Failed to parse compose file: Invalid proto: tc',
				);
			}
		});

		it('should reject a host IP without a host port', async () => {
			for (const fixture of [
				'ports_host_ip_short',
				'ports_host_ip_short_ipv6',
				'ports_host_ip_long',
			]) {
				try {
					await parse(
						`test/fixtures/compose/services/unsupported/${fixture}.yml`,
					);
					expect.fail(`Expected compose parser to reject ${fixture}`);
				} catch (error) {
					expect(error, fixture).to.be.instanceOf(ServiceError);
					expect(error).to.have.property(
						'message',
						'service.ports cannot set a host IP without a host port',
					);
					expect(error).to.have.property('serviceName', 'main');
				}
			}
		});

		it('should parse restart policy', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/restart.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						restart: 'always',
					},
					one: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						restart: 'on-failure',
					},
					two: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						restart: 'no',
					},
					three: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						restart: 'unless-stopped',
					},
					four: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						restart: 'on-failure:3',
					},
				},
			});
		});

		it('should reject unsupported security_opt settings', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/security_opt_unsupported.yml',
				);
				expect.fail(
					'Expected compose parser to reject unsupported security_opt settings',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'Only no-new-privileges and unconfined apparmor and seccomp are allowed for service.security_opt',
				);
			}
		});

		it('should allow no-new-privileges and unconfined apparmor and seccomp in security_opt, normalizing the separator to `=`', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/security_opt_supported.yml',
			);
			expect(composition.services.main.security_opt).to.deep.equal([
				'no-new-privileges=true',
				'apparmor=unconfined',
				'seccomp=unconfined',
			]);
		});

		it('should preserve profiles on services that declare them', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/profiles.yml',
			);
			// Services with profiles must be kept, not filtered out by compose-go
			expect(composition.services.main.profiles).to.equal(undefined);
			expect(composition.services.debug.profiles).to.deep.equal([
				'debug',
				'trace-2.0',
			]);
		});

		it('should reject invalid profile names', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/profiles_invalid.yml',
				);
				expect.fail('Expected compose parser to reject invalid profile names');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.profiles "invalid profile!" is not a valid profile name',
				);
			}
		});

		it('should reject volumes of type bind', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_bind.yml',
				);
				expect.fail('Expected compose parser to reject volumes of type bind');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "bind"',
				);
			}
		});

		it('should reject volumes of type bind with relative paths', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_bind_relative.yml',
				);
				expect.fail(
					'Expected compose parser to reject volumes of type bind with relative paths',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "bind"',
				);
			}
		});

		it('should reject volumes of type bind with relative paths', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_bind_relative.yml',
				);
				expect.fail(
					'Expected compose parser to reject volumes of type bind with relative paths',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "bind"',
				);
			}
		});

		it('should reject volumes of type bind with relative paths', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_bind_relative.yml',
				);
				expect.fail(
					'Expected compose parser to reject volumes of type bind with relative paths',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "bind"',
				);
			}
		});

		it('should reject volumes of type image', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_image.yml',
				);
				expect.fail('Expected compose parser to reject volumes of type image');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "image"',
				);
			}
		});

		it('should reject volumes of type npipe', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_npipe.yml',
				);
				expect.fail('Expected compose parser to reject volumes of type npipe');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "npipe"',
				);
			}
		});

		it('should reject volumes of type cluster', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_cluster.yml',
				);
				expect.fail(
					'Expected compose parser to reject volumes of type cluster',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'main');
				expect(error).to.have.property(
					'message',
					'service.volumes cannot be of type "cluster"',
				);
			}
		});

		it('should reject invalid volume definitions', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_invalid.yml',
				);
				expect.fail(
					'Expected compose parser to reject invalid volume definitions',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property(
					'message',
					'service.volumes {"type":"volume","target":"thisIsNotAValidVolume","volume":{}} must specify source and target',
				);
				expect(error).to.have.property('serviceName', 'main');
			}
		});

		it('should reject a composition where a volume definition is missing in top-level volumes', async () => {
			try {
				await parse(
					'test/fixtures/compose/services/unsupported/volume_missing.yml',
				);
				expect.fail(
					'Expected compose parser to reject a composition where a volume definition is missing in top-level volumes',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Failed to parse compose file: service "main" refers to undefined volume thisIsNotAValidVolume: invalid compose project',
				);
			}
		});

		it('should convert allowed bind mounts to labels', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/volumes_allowed_bind_mount.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							'io.balena.features.balena-socket': '1',
							'io.balena.features.dbus': '1',
							'io.balena.features.sysfs': '1',
							'io.balena.features.procfs': '1',
							'io.balena.features.kernel-modules': '1',
							'io.balena.features.firmware': '1',
							'io.balena.features.journal-logs': '1',
						},
					},
				},
			});
		});

		// QUESTION: This is balena-compose's current behavior, should we loosen the requirements?
		it('should not convert allowed bind mounts to labels if not all bind mounts associated with label are present', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/volumes_allowed_bind_mount_partial.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							// balena-socket only requires that one of either bind mount be present
							'io.balena.features.balena-socket': '1',
						},
					},
				},
			});
		});

		it('should normalize service volumes to short syntax', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/volumes.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						volumes: ['vol1:/data', 'vol2:/run:ro', 'vol3:/app'],
					},
				},
				volumes: {
					vol1: {},
					vol2: {},
					vol3: {},
				},
			});
		});

		it('should reject if service volume of type volume defines volume options', async () => {
			try {
				await parse(
					'test/fixtures/compose/build/unsupported/volume_options.yml',
				);
				expect.fail(
					'Expected compose parser to reject if service volume of type volume defines volume options',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property(
					'message',
					'long syntax service.volumes are not supported',
				);
			}
		});

		it('should reject if service volume of type tmpfs defines tmpfs options', async () => {
			try {
				await parse(
					'test/fixtures/compose/build/unsupported/tmpfs_options.yml',
				);
				expect.fail(
					'Expected compose parser to reject if service volume of type tmpfs defines tmpfs options',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property(
					'message',
					'long syntax service.volumes are not supported',
				);
			}
		});

		// QUESTION: This isn't currently supported in SV but balena-compose allows it,
		// should we continue to allow it?
		it('should allow short syntax tmpfs options', async () => {
			const composition = await parse(
				'test/fixtures/compose/build/unsupported/tmpfs_short_syntax_options.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						tmpfs: ['/tmp:mode=755,uid=1000,gid=1000,size=100m'],
					},
				},
			});
		});

		it('should add image as build tag if present', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/image_build.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						build: {
							context: '.',
							dockerfile: 'Dockerfile',
							tags: ['alpine:latest'],
						},
						command: ['sh', '-c', 'sleep infinity'],
					},
				},
			});
		});

		it('should warn if service.container_name is present and remove it', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/container_name.yml',
			);
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				'service.container_name is not supported. Removing from the composition',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sleep', 'infinity'],
					},
				},
			});
		});

		it('should reject newly supported compose fields', async () => {
			const cases: Array<[string, string]> = [
				['newly_supported_fields.yml', 'service.uts is not supported'],
				[
					'newly_supported_healthcheck.yml',
					'service.healthcheck.start_interval is not supported',
				],
				[
					'newly_supported_networks.yml',
					'service.network.ipv6_address is not supported',
				],
				['pid.yml', 'service.pid service:one is not supported'],
			];
			for (const [fixture, warning] of cases) {
				warnStub.resetHistory();
				try {
					await parse(`test/fixtures/compose/services/unsupported/${fixture}`);
					expect.fail(`expected ${fixture} to be rejected`);
				} catch (error) {
					expect(error).to.be.instanceOf(ServiceError);
					expect(error).to.have.property(
						'message',
						'service uses compose fields that no Supervisor supports yet',
					);
					expect(warnStub.lastCall.args[0]).to.equal(warning);
				}
			}
		});

		it('should add sw.supervisor contract if annotations or runtime are present', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/supervisor_gated.yml',
			);
			const descriptors = toImageDescriptors(composition);
			const contractOf = (name: string) =>
				descriptors.find((d) => d.serviceName === name)?.contract;
			const supervisorRequirement = {
				type: 'sw.supervisor',
				version: '>=19.3.0',
			};
			expect(contractOf('annotated')).to.deep.equal({
				type: 'sw.container',
				slug: 'contract-for-annotated',
				requires: [supervisorRequirement],
			});
			expect(contractOf('runtime')).to.deep.equal({
				type: 'sw.container',
				slug: 'contract-for-runtime',
				requires: [supervisorRequirement],
			});
			expect(contractOf('labelled')).to.deep.equal({
				type: 'sw.container',
				slug: 'contract-for-labelled',
				requires: [
					{ type: 'sw.supervisor', version: '>=20.0.0' },
					supervisorRequirement,
				],
			});
			expect(contractOf('plain')).to.be.undefined;
		});

		it('should allow bind mounts under /tmp behind a sw.supervisor contract', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/volumes_tmp_bind_mount.yml',
			);
			expect(composition.services.main.volumes).to.deep.equal([
				'/tmp/argus_socket:/tmp/argus_socket',
				'/tmp/data:/data:ro',
				'/tmp/long:/long',
			]);
			expect(toImageDescriptors(composition)[0].contract).to.deep.equal({
				type: 'sw.container',
				slug: 'contract-for-main',
				requires: [{ type: 'sw.supervisor', version: '>=19.2.0' }],
			});
			expect(warnStub.lastCall.args[0]).to.equal(
				'Service "main" bind mounts a host path under /tmp, which requires Supervisor >=19.2.0',
			);
		});

		// Parse a compose file with the given volumes for service `main`, in a
		// project directory below the OS temporary directory
		const parseVolumes = async (volumes: unknown[], extra = {}) => {
			const dir = await fs.mkdtemp(join(tmpdir(), 'bind-'));
			try {
				const file = join(dir, 'compose.yml');
				await fs.writeFile(
					file,
					JSON.stringify({
						services: { main: { image: 'alpine', volumes, ...extra } },
					}),
				);
				return await parse(file);
			} finally {
				await fs.rm(dir, { recursive: true });
			}
		};

		const rejectedBinds: Array<[string, unknown]> = [
			['/tmp', '/tmp:/data'],
			['a path that leaves /tmp', '/tmp/../etc:/data'],
			['a path with the prefix /tmp only', '/tmpfoo:/data'],
			['a relative source', './data:/data'],
			[
				'a source with a colon',
				{ type: 'bind', source: '/tmp/a:b', target: '/d' },
			],
			[
				'a target with a colon',
				{ type: 'bind', source: '/tmp/a', target: '/d:e' },
			],
			[
				'propagation',
				{
					type: 'bind',
					source: '/tmp/a',
					target: '/d',
					bind: { propagation: 'shared' },
				},
			],
			[
				'create_host_path: false',
				{
					type: 'bind',
					source: '/tmp/a',
					target: '/d',
					bind: { create_host_path: false },
				},
			],
			[
				'consistency',
				{ type: 'bind', source: '/tmp/a', target: '/d', consistency: 'cached' },
			],
		];
		for (const [name, volume] of rejectedBinds) {
			it(`should reject a bind mount with ${name}`, async () => {
				const error = await parseVolumes([volume]).catch((e) => e);
				expect(error).to.be.instanceOf(ServiceError);
				expect(error.message).to.include(
					'service.volumes cannot be of type "bind"',
				);
			});
		}

		it('should add one sw.supervisor requirement for a /tmp bind mount with runtime', async () => {
			const composition = await parseVolumes(['/tmp/a:/a'], {
				runtime: 'runc',
			});
			expect(toImageDescriptors(composition)[0].contract).to.deep.equal({
				type: 'sw.container',
				slug: 'contract-for-main',
				requires: [{ type: 'sw.supervisor', version: '>=19.3.0' }],
			});
		});

		it('should leave io.balena.features.optional to the user', async () => {
			// An older Supervisor rejects the release rather than skipping the
			// service, since we cannot tell which services the app can do without
			const { services } = await parse(
				'test/fixtures/compose/services/supervisor_gated.yml',
			);
			const optional = (name: string) =>
				services[name].labels?.['io.balena.features.optional'];
			expect(optional('annotated')).to.be.undefined;
			expect(optional('runtime')).to.be.undefined;
			expect(optional('required')).to.equal('false');
		});

		it('should not add a contract if only already-supported compose fields are present', async () => {
			const composition = await parse(
				'test/fixtures/compose/services/no_newly_supported.yml',
			);
			const descriptors = toImageDescriptors(composition);
			expect(descriptors[0].contract).to.be.undefined;
		});
	});

	describe('service.build', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should normalize service build config', async () => {
			const composition = await parse(
				'test/fixtures/compose/build/supported_fields.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						build: {
							context: '.',
							dockerfile: 'Dockerfile',
							args: {
								ARG2: 'value2',
							},
							cache_from: ['my_cache', 'my_cache2'],
							extra_hosts: ['host1:127.0.0.1', 'host2:127.0.0.2'],
							labels: {
								'com.example.label': 'value',
								'com.example.label2': 'value2',
							},
							shm_size: '1073741824',
							target: 'my_target',
						},
						command: ['sleep', 'infinity'],
					},
				},
			});
		});

		it('should normalize service build context paths', async () => {
			const composition = await parse(
				'test/fixtures/compose/build/context.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						build: {
							context: '.',
							dockerfile: 'Dockerfile.main',
						},
						command: ['sleep', 'infinity'],
					},
					one: {
						build: {
							context: 'one',
							dockerfile: 'Dockerfile.one',
						},
						command: ['sleep', 'infinity'],
					},
					two: {
						build: {
							context: 'two',
							dockerfile: 'Dockerfile.two',
						},
						command: ['sleep', 'infinity'],
					},
					three: {
						build: {
							context: 'three',
							dockerfile: 'Dockerfile.three',
						},
						command: ['sleep', 'infinity'],
					},
				},
			});
		});

		it('should reject remote build context', async () => {
			try {
				await parse(
					'test/fixtures/compose/build/unsupported/context_remote.yml',
				);
				expect.fail('Expected compose parser to reject remote build context');
			} catch (error) {
				expect(error).to.be.instanceOf(ServiceError);
				expect(error).to.have.property('serviceName', 'remote');
				expect(error).to.have.property(
					'message',
					'service.build.context cannot be a remote context',
				);
			}
		});

		it('should reject forbidden build config fields', async () => {
			for (const field of BUILD_CONFIG_DENY_LIST) {
				try {
					await parse(`test/fixtures/compose/build/unsupported/${field}.yml`);
					expect.fail(`Expected compose parser to reject build.${field}`);
				} catch (error) {
					if (['secrets', 'configs'].includes(field)) {
						expect(error).to.be.instanceOf(ValidationError);
						expect(error).to.have.property(
							'message',
							'Top-level secrets and/or configs are not supported',
						);
					} else {
						expect(error).to.be.instanceOf(ServiceError);
						expect(error).to.have.property('serviceName', 'main');
						expect(error).to.have.property(
							'message',
							`service.build.${field} is not allowed`,
						);
					}
				}
			}
		});

		it('should warn when io.balena.private namespace is used in labels', async () => {
			const composition = await parse(
				'test/fixtures/compose/build/label_namespace.yml',
			);
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				NAMESPACED_LABEL_ERROR_MESSAGE,
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						build: {
							context: '.',
							dockerfile: 'Dockerfile',
							labels: {
								'io.balena.private.foo': 'bar',
							},
						},
						command: null,
					},
				},
			});
		});
	});

	describe('networks', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should normalize network config', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/supported_fields.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						command: ['sh', '-c', 'sleep infinity'],
						image: 'alpine:latest',
						networks: {
							my_network: null,
							my_network_2: null,
						},
					},
				},
				networks: {
					my_network: {
						driver: 'bridge',
						driver_opts: {
							'com.docker.network.driver.mtu': '1500',
						},
						ipam: {
							driver: 'default',
							config: [
								{
									subnet: '2001:db8::/64',
									gateway: '2001:db8::1',
									ip_range: '2001:db8:1::/64',
									// aux_addresses: { // Not yet supported by Supervisor
									// 	host1: '2001:db8:1::1',
									// 	host2: '2001:db8:1::2',
									// 	host3: '2001:db8:1::3',
									// },
								},
								{
									subnet: '2021:db8::/64',
									gateway: '2021:db8::1',
									ip_range: '2021:db8:1::/64',
									// aux_addresses: { // Not yet supported by Supervisor
									// 	host1: '2021:db8:1::1',
									// 	host2: '2021:db8:1::2',
									// 	host3: '2021:db8:1::3',
									// },
								},
							],
						},
						internal: true,
						labels: {
							'io.balena.label': 'test',
						},
						// enable_ipv4: false,
						// enable_ipv6: true, // Not yet supported by Engine
					},
					my_network_2: {
						driver: 'bridge',
						ipam: {
							driver: 'default',
							config: [
								{
									subnet: '10.0.0.0/16',
									gateway: '10.0.0.1',
									ip_range: '10.0.1.0/24',
									// aux_addresses: { // Not yet supported by Supervisor
									// 	host1: '10.0.1.1',
									// 	host2: '10.0.1.2',
									// 	host3: '10.0.1.3',
									// },
								},
							],
						},
						labels: {
							'io.balena.label': 'test2',
						},
						// enable_ipv6: false, // Not yet supported by Engine
					},
				},
			});
		});

		it('should reject unsupported network config fields', async () => {
			for (const field of NETWORK_CONFIG_DENY_LIST) {
				try {
					await parse(
						`test/fixtures/compose/networks/unsupported/${field}.yml`,
					);
					expect.fail(`Expected compose parser to reject network.${field}`);
				} catch (error) {
					expect(error).to.be.instanceOf(ComposeError);
					expect(error).to.have.property(
						'message',
						`network.${field} is not allowed`,
					);
				}
			}
		});

		it('should reject non-bridge or non-default network drivers', async () => {
			try {
				await parse(
					'test/fixtures/compose/networks/unsupported/driver_custom.yml',
				);
				expect.fail(
					'Expected compose parser to reject non-bridge or non-default network drivers',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Only "bridge" and "default" are supported for network.driver, got "custom"',
				);
			}
		});

		it('should remove the implicit default network', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/implicit_default.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						command: null,
						image: 'alpine:latest',
					},
					other: {
						command: null,
						image: 'alpine:latest',
					},
				},
			});
		});

		it('should keep a default network which declares its own config', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/implicit_default_configured.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						command: null,
						image: 'alpine:latest',
						networks: {
							default: null,
						},
					},
				},
				networks: {
					default: {
						driver_opts: {
							'com.docker.network.bridge.name': 'mybridge',
						},
						ipam: {},
					},
				},
			});
		});

		it('should keep a default network listed alongside other networks', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/implicit_default_multi_network.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						command: null,
						image: 'alpine:latest',
						networks: {
							default: null,
							other: null,
						},
					},
					solo: {
						command: null,
						image: 'alpine:latest',
					},
				},
				networks: {
					default: {
						ipam: {},
					},
					other: {
						ipam: {},
					},
				},
			});
		});

		it('should keep default network references which declare their own config', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/implicit_default_reference_config.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						command: null,
						image: 'alpine:latest',
						networks: {
							default: {
								aliases: ['main-alias'],
							},
						},
					},
					other: {
						command: null,
						image: 'alpine:latest',
					},
				},
				networks: {
					default: {
						ipam: {},
					},
				},
			});
		});

		it('should warn if com.docker.network.bridge.name driver_opts is present', async () => {
			await parse('test/fixtures/compose/networks/driver_opt_bridge_name.yml');
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				'com.docker.network.bridge.name network.driver_opt may interfere with device firewall',
			);
		});

		it('should warn when io.balena.private namespace is used in labels', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/label_namespace.yml',
			);
			expect(warnStub.callCount).to.equal(1);
			expect(warnStub.firstCall.args[0]).to.equal(
				NAMESPACED_LABEL_ERROR_MESSAGE,
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						networks: {
							my_network: null,
						},
					},
				},
				networks: {
					my_network: {
						ipam: {},
						labels: {
							'io.balena.private.foo': 'bar',
						},
					},
				},
			});
		});

		it('should remove network.name', async () => {
			const composition = await parse(
				'test/fixtures/compose/networks/unsupported/name.yml',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						networks: {
							my_network: null,
						},
					},
				},
				networks: {
					my_network: {
						ipam: {},
					},
				},
			});
		});

		it('should reject network.ipam.config.aux_addresses', async () => {
			try {
				await parse(
					'test/fixtures/compose/networks/unsupported/aux_addresses.yml',
				);
				expect.fail(
					'Expected compose parser to reject network.ipam.config.aux_addresses',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'network.ipam.config.aux_addresses is not supported',
				);
			}
		});

		it('should reject enable_ipv4', async () => {
			try {
				await parse(
					'test/fixtures/compose/networks/unsupported/enable_ipv4.yml',
				);
				expect.fail('Expected compose parser to reject enable_ipv4');
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'enable_ipv4 is not supported',
				);
			}
		});

		it('should reject enable_ipv4 set to false', async () => {
			try {
				await parse(
					'test/fixtures/compose/networks/unsupported/enable_ipv4_false.yml',
				);
				expect.fail('Expected compose parser to reject enable_ipv4');
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'enable_ipv4 is not supported',
				);
			}
		});
	});

	describe('volumes', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should normalize volume config', async () => {
			const composition = await parse(
				'test/fixtures/compose/volumes/supported_fields.yml',
			);
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						volumes: ['my_volume:/app'],
					},
				},
				volumes: {
					my_volume: {
						driver: 'local',
						driver_opts: {
							type: 'tmpfs',
							o: 'size=100m,uid=1000,gid=1000,mode=700',
							device: 'tmpfs',
						},
						labels: {
							'io.foo.bar': 'baz',
						},
					},
				},
			});
		});

		it('should normalize a volume without configuration to an empty object', async () => {
			const composition = await parse('test/fixtures/compose/volumes/null.yml');
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						volumes: ['my-volume:/data'],
					},
				},
				volumes: {
					'my-volume': {},
				},
			});
		});

		it('should reject unsupported volume config fields', async () => {
			for (const field of VOLUME_CONFIG_DENY_LIST) {
				try {
					await parse(`test/fixtures/compose/volumes/unsupported/${field}.yml`);
					expect.fail(`Expected compose parser to reject volume.${field}`);
				} catch (error) {
					expect(error).to.be.instanceOf(ComposeError);
					expect(error).to.have.property(
						'message',
						`volume.${field} is not allowed`,
					);
				}
			}
		});

		it('should reject non-local or non-default volume drivers', async () => {
			try {
				await parse(
					'test/fixtures/compose/volumes/unsupported/driver_custom.yml',
				);
				expect.fail(
					'Expected compose parser to reject non-local or non-default volume drivers',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ComposeError);
				expect(error).to.have.property(
					'message',
					'Only "local" and "default" are supported for volume.driver, got "custom"',
				);
			}
		});

		it('should remove volume.name', async () => {
			const composition = await parse(
				'test/fixtures/compose/volumes/unsupported/name.yml',
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						volumes: ['my_volume:/app'],
					},
				},
				volumes: {
					my_volume: {},
				},
			});
		});
	});

	// See https://docs.docker.com/reference/compose-file/merge/
	describe('multiple file merging', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		it('should merge scalars by adding missing entries and merging conflicting ones', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/scalar-base.yml',
				'test/fixtures/compose/merge/scalar-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					web: {
						image: 'nginx:1.19',
						command: null,
						restart: 'no',
						init: true,
						mem_limit: '1073741824', // 1g
						networks: {
							backend: null,
							frontend: null,
						},
						volumes: ['web-data:/var/www/html'],
					},
				},
				networks: {
					backend: {
						ipam: {},
					},
					frontend: {
						ipam: {},
					},
				},
				volumes: {
					'web-data': {},
				},
			});
		});

		it('should replace shell commands', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/shell-base.yml',
				'test/fixtures/compose/merge/shell-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					web: {
						image: 'nginx:1.19',
						command: ['sh', '-c', 'sleep 50'],
						entrypoint: ['sh', '-c', 'sleep 51'],
						healthcheck: {
							test: ['CMD', 'curl', '-f', 'http://localhost:3001'],
						},
					},
				},
			});
		});

		it('should merge mappings by adding missing entries and merging conflicting ones', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/mapping-base.yml',
				'test/fixtures/compose/merge/mapping-override-1.yml',
				'test/fixtures/compose/merge/mapping-override-2.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					web: {
						image: 'nginx:1.21',
						command: ['sh', '-c', "echo 'one' && sleep infinity"],
						environment: {
							DEBUG: 'false',
							LOG_LEVEL: 'info',
							NEW_VAR: 'value',
							THIRD_VAR: 'third',
						},
						networks: {
							frontend: null,
						},
						labels: {
							'io.balena.test.app': 'myapp',
							'io.balena.test.tier': 'database',
							'io.balena.test.environment': 'dev',
							'io.balena.test.third': 'true',
						},
					},
					db: {
						image: 'postgres:13',
						command: ['sh', '-c', "echo 'db' && sleep infinity"],
						environment: {
							POSTGRES_DB: 'mydb',
							POSTGRES_USER: 'user',
							POSTGRES_PASSWORD: 'pass',
						},
					},
					cache: {
						image: 'redis:6',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							'io.balena.test.tier': 'backend',
						},
					},
				},
				networks: {
					frontend: {
						ipam: {},
						labels: {
							'io.balena.test.network': 'frontend2',
							'io.balena.test.network2': 'frontend',
						},
					},
				},
			});
		});

		it('should merge sequences by appending values', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/sequence-base.yml',
				'test/fixtures/compose/merge/sequence-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					app: {
						image: 'node:18',
						command: ['npm', 'run', 'dev'],
						ports: ['3000:3000', '9229:9229', '3001:3001', '80:80'],
						dns: ['1.1.1.1', '8.8.8.8'],
						dns_search: ['test.local', 'dev.local', 'test2.local'],
						depends_on: ['cache', 'db'],
						tmpfs: ['/tmp', '/run'],
						devices: ['/dev/sdb:/dev/sdb:rw'],
					},
					db: {
						image: 'postgres:13',
						command: ['sh', '-c', "echo 'db' && sleep infinity"],
						environment: {
							POSTGRES_DB: 'mydb',
							POSTGRES_DB_2: 'mydb2',
						},
					},
					cache: {
						image: 'redis:6',
						command: ['sh', '-c', 'sleep infinity'],
					},
				},
			});
		});

		// See https://docs.docker.com/reference/compose-file/merge/#unique-resources
		it('should only append entries that do not violate uniqueness constraints', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/uniqueness-base.yml',
				'test/fixtures/compose/merge/uniqueness-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					web: {
						image: 'nginx:1.19',
						command: null,
						ports: ['3000:3000', '80:80/udp', '3000:3000/udp', '80:80'],
						volumes: ['static-data:/html', 'web-data:/static'],
					},
				},
				volumes: {
					'web-data': {},
					'static-data': {},
				},
			});
		});

		// See https://docs.docker.com/reference/compose-file/merge/#reset-value
		it('should respect !reset YAML tag to override a previously set value', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/reset-base.yml',
				'test/fixtures/compose/merge/reset-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					app: {
						image: 'myapp',
						command: null,
					},
				},
			});
		});

		// See https://docs.docker.com/reference/compose-file/merge/#replace-value
		it('should respect !override YAML tag to replace a previously set value', async () => {
			const composition = await parse([
				'test/fixtures/compose/merge/replace-base.yml',
				'test/fixtures/compose/merge/replace-override.yml',
			]);

			expect(composition).to.deep.equal({
				services: {
					app: {
						image: 'myapp',
						command: null,
						ports: ['8443:443'],
					},
				},
			});
		});
	});

	describe('advanced features', () => {
		let warnStub: SinonStub;

		beforeEach(() => {
			warnStub = stub(console, 'warn');
		});

		afterEach(() => {
			warnStub.restore();
		});

		// See https://docs.docker.com/reference/compose-file/fragments/
		it('should support fragments', async () => {
			const composition = await parse('test/fixtures/compose/fragments.yml');

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: null,
						volumes: ['db-data:/data', 'metrics:/metrics'],
						environment: {
							CONFIG_KEY: 'value1',
							EXAMPLE_KEY: 'value2',
							DEMO_VAR: 'value3',
						},
						dns: ['1.1.1.1', '1.0.0.1'],
					},
					second: {
						image: 'alpine:latest',
						command: null,
						environment: {
							CONFIG_KEY: 'value1',
							EXAMPLE_KEY: 'value2-override',
							DEMO_VAR: 'value3',
						},
						dns: ['1.1.1.1', '1.0.0.1'],
					},
				},
				volumes: {
					'db-data': {
						labels: {
							'io.balena.test': 'true',
							'io.balena.test2': 'true',
						},
					},
					metrics: {
						labels: {
							'io.balena.test': 'false',
							'io.balena.test2': 'true',
						},
					},
				},
			});
		});

		// See https://docs.docker.com/reference/compose-file/extension/
		it('should support extensions', async () => {
			const composition = await parse('test/fixtures/compose/extensions.yml');

			expect(composition).to.deep.equal({
				services: {
					first: {
						image: 'my-image:latest',
						command: null,
						environment: {
							CONFIG_KEY: 'value1',
							EXAMPLE_KEY: 'value2',
						},
						annotations: {
							'io.balena.test': 'true',
						},
					},
					second: {
						image: 'another-image:latest',
						command: null,
						environment: {
							CONFIG_KEY: 'value1',
							EXAMPLE_KEY: 'value2',
						},
						annotations: {
							'io.balena.test': 'true',
						},
					},
					third: {
						image: 'my-image:latest',
						command: null,
						environment: {
							KEY1: 'VALUE1',
							KEY2: 'VALUE2',
							YET_ANOTHER: 'VARIABLE',
						},
					},
				},
			});
		});

		it('should support include directives', async () => {
			const composition = await parse(
				'test/fixtures/compose/include/main.yml',
				{
					hostEnvironment: true,
				},
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: null,
						depends_on: ['child'],
					},
					child: {
						image: 'alpine:latest',
						command: null,
						environment: {
							CHILD_VAR: 'child_value',
						},
					},
					child2: {
						image: 'alpine:latest',
						command: null,
						environment: {
							CHILD2_VAR: 'child2_value',
							CHILD2_VAR2: 'child2_value2',
						},
					},
					child3: {
						image: 'alpine:latest',
						command: null,
						environment: {
							CHILD3_VAR: 'child3_value',
						},
					},
				},
			});
		});

		it('should support variable interpolation', async () => {
			// Set environment variables for interpolation
			process.env.IMAGE_TAG = '3.18';
			process.env.APP_PORT = '8080';
			process.env.APP_ENV = 'production';
			process.env.DB_NAME = 'myapp_db';

			const composition = await parse(
				'test/fixtures/compose/interpolation/compose.yml',
				{ hostEnvironment: true },
			);

			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:3.18',
						command: null,
						environment: {
							NODE_ENV: 'production',
							DATABASE: 'myapp_db',
							PORT: '8080',
							DEFAULT_VAR: 'default_value',
							VALUE_FROM_DOTENV: 'value_from_dotenv',
						},
						ports: ['8080:8080'],
					},
				},
			});

			// Clean up environment variables
			delete process.env.IMAGE_TAG;
			delete process.env.APP_PORT;
			delete process.env.APP_ENV;
			delete process.env.DB_NAME;
		});

		it('should let the shell environment win over the .env file', async () => {
			await withEnv(
				{
					IMAGE_TAG: '3.18',
					APP_PORT: '8080',
					APP_ENV: 'production',
					DB_NAME: 'myapp_db',
					VALUE_FROM_DOTENV: 'from_shell',
				},
				async () => {
					const composition = await parse(
						'test/fixtures/compose/interpolation/compose.yml',
						{ hostEnvironment: true },
					);
					expect(composition.services.main.environment).to.include({
						VALUE_FROM_DOTENV: 'from_shell',
					});
				},
			);
		});

		it('should not read the .env file without hostEnvironment', async () => {
			// The builder relies on this: a .env next to the compose file is a
			// secondary file like any other on the untrusted path
			const fixture = 'test/fixtures/compose/dotenv/compose.yml';
			const trusted = await parse(fixture, { hostEnvironment: true });
			expect(trusted.services.main.environment).to.deep.equal({
				FROM_DOTENV: 'from_dotenv',
			});

			const untrusted = await parse(fixture);
			expect(untrusted.services.main.environment).to.deep.equal({
				FROM_DOTENV: '',
			});
		});
	});

	describe('contract validation', () => {
		it('should validate contract labels', async () => {
			const composition = await parse('test/fixtures/contracts/valid.yml');
			expect(composition).to.deep.equal({
				services: {
					main: {
						image: 'alpine:latest',
						command: ['sh', '-c', 'sleep infinity'],
						labels: {
							'io.balena.features.requires.sw.arch': 'amd64',
							'io.balena.features.requires.sw.supervisor': '16.0.0',
							'io.balena.features.requires.sw.l4t': '3.10',
						},
					},
				},
			});
		});

		it('should reject if label `io.balena.features.requires.sw.supervisor` uses a wrong version range', async () => {
			try {
				await parse(
					'test/fixtures/contracts/unsupported/invalid_sw_supervisor.yml',
				);
				expect.fail(
					'Expected compose parser to throw if label `io.balena.features.requires.sw.supervisor` uses a wrong version range',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ValidationError);
				expect(error).to.have.property(
					'message',
					"Invalid value for label 'io.balena.features.requires.sw.supervisor'. Expected a valid semver range; got 'not-valid'",
				);
			}
		});

		it('should reject if label `io.balena.features.requires.sw.l4t` uses a wrong version range', async () => {
			try {
				await parse('test/fixtures/contracts/unsupported/invalid_sw_l4t.yml');
				expect.fail(
					'Expected compose parser to throw if label `io.balena.features.requires.sw.l4t` uses a wrong version range',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ValidationError);
				expect(error).to.have.property(
					'message',
					"Invalid value for label 'io.balena.features.requires.sw.l4t'. Expected a valid semver range; got 'not-valid'",
				);
			}
		});

		it('should reject if label `io.balena.features.requires.arch.sw` uses an invalid architecture', async () => {
			try {
				await parse('test/fixtures/contracts/unsupported/invalid_arch_sw.yml');
				expect.fail(
					'Expected compose parser to throw if label `io.balena.features.requires.arch.sw` uses an invalid architecture',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ValidationError);
				expect(error).to.have.property(
					'message',
					"Invalid value for label 'io.balena.features.requires.arch.sw'. Expected a valid architecture string got 'not-valid'",
				);
			}
		});

		it('should reject if label `io.balena.features.requires.sw.balena-os` uses a wrong version range', async () => {
			try {
				await parse(
					'test/fixtures/contracts/unsupported/invalid_sw_balena_os.yml',
				);
				expect.fail(
					'Expected compose parser to throw if label `io.balena.features.requires.sw.balena-os` uses a wrong version range',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ValidationError);
				expect(error).to.have.property(
					'message',
					"Invalid value for label 'io.balena.features.requires.sw.balena-os'. Expected a valid semver range; got 'not-valid'",
				);
			}
		});

		it('should reject if label `io.balena.features.requires.sw.linux` uses a wrong version range', async () => {
			try {
				await parse('test/fixtures/contracts/unsupported/invalid_sw_linux.yml');
				expect.fail(
					'Expected compose parser to throw if label `io.balena.features.requires.sw.linux` uses a wrong version range',
				);
			} catch (error) {
				expect(error).to.be.instanceOf(ValidationError);
				expect(error).to.have.property(
					'message',
					"Invalid value for label 'io.balena.features.requires.sw.linux'. Expected a valid semver range; got 'not-valid'",
				);
			}
		});
	});
});
