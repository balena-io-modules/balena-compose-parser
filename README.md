# balena-compose-parser

A TypeScript wrapper around [compose-go](https://github.com/compose-spec/compose-go) that parses and validates Docker Compose files for balena applications.

## Overview

This project provides a Node.js library that uses a Go binary (built from compose-go) to parse Docker Compose files and normalize them for use with balena. It handles:

- Parsing standard Docker Compose files
- Validating balena-specific constraints
- Converting compose configurations to balena-compatible formats
- Transforming compositions into image descriptors for building/pulling

## Requirements

- Node.js 20+
- Go 1.24+ (for local builds)

## Installation
```
npm i @balena/compose-parser
```

## Architecture

The project consists of two main components:

1. **Go Binary** (`lib/main.go`): A wrapper around compose-go that outputs structured JSON
2. **TypeScript Library** (`lib/`): Node.js library that calls the Go binary and processes results

## Building

```bash
# Build everything
npm run build

# Build Go binary only
npm run build:go
```

## Testing

### Unit Tests
```bash
npm run test
```
Runs TypeScript unit tests that test the library functions directly. This does not cover the entirety of the functionality, as due to CI constraints, tests using the Go binary are performed in Docker.

### Integration Tests
```bash
npm run test:compose

# Or the following if running build:go first:
npm run test:integration
```

The integration tests validate the functionality of the compose-go wrapper for parsing input compose files. `npm run test:compose` is for running the tests in Docker, but the tests can be run directly if a built Go binary is available as generated from `npm run build:go`.

## Development Scripts

```bash
# Check for linting issues
npm run lint

# Fix auto-fixable linting issues
npm run lint-fix
```

## API

### Basic Usage

```typescript
import { parse, defaultComposition, toImageDescriptors } from '@balena/compose-parser';

// Parse a compose file
const composition = await parse('docker-compose.yml');

// Parse multiple compose files (later files override earlier ones)
const composition = await parse([
  'docker-compose.yml', 
  'docker-compose.override.yml'
]);

// Convert composition to image descriptors for building/pulling
const imageDescriptors = toImageDescriptors(composition);
```

### Parse options

By default `parse()` reads nothing outside the compose files you name. Not this
process's environment, and not `env_file`, `label_file`, `include` or
`extends.file`.

```typescript
// Written by whoever is running this process
const trusted = await parse('docker-compose.yml', { hostEnvironment: true });

// Someone else's file. Keep the defaults, and skip interpolation if it has been
// interpolated already
const untrusted = await parse('docker-compose.yml', { skipInterpolation: true });
```

| Option | Default | Effect when on |
| --- | --- | --- |
| `hostEnvironment` | `false` | `${VAR}` and valueless `environment` entries resolve from this process's environment, and `env_file`, `label_file`, `include` and `extends.file` are followed and folded in |
| `skipInterpolation` | `false` | `${VAR}` references are left verbatim |

The two options cover different things, which is why they are separate.

```yaml
environment:
  - SOME_VARIABLE              # valueless, resolved by name, hostEnvironment
  - OTHER=${SOME_VARIABLE}     # substitution, skipInterpolation
```

Substitution still happens on the defaults, against an empty environment, so
`${VAR}` becomes an empty string while `${VAR:-fallback}` gives its fallback.
That keeps a compose file written around defaults working.

`hostEnvironment` also allows secondary files, and puts no limit on where they
point. An untrusted file can name any path this process can read, including
`/proc/<pid>/environ`, so leaving it off is what keeps a parse self-contained. With
it off, a file that names one is rejected with a `SecondaryFileError` whose
`field` is the dotted path at fault, such as `services.app.env_file`.

Both defaults were effectively on before v1.0.0, so a caller relying on either
has to say so now.

### Serializing

`serialize()` writes a parsed composition back out as a single, self-contained
`docker-compose.yml`. Pair it with the parse options above to move a compose
file from a machine that can resolve it to one that must not try.

```typescript
import * as fs from 'node:fs/promises';
import { parse, serialize } from '@balena/compose-parser';

// On the user's machine: resolve everything against their environment and files
const composition = await parse('docker-compose.yml', { hostEnvironment: true });
await fs.writeFile('folded.yml', serialize(composition));

// On the builder: re-read it without touching the environment or the filesystem
const reparsed = await parse('folded.yml', { skipInterpolation: true });
// deep-equals `composition`
```

The output carries no `env_file`, `label_file`, `include` or `extends`, since
`parse()` has already folded those in.

Whatever reads the output **must** parse it with `skipInterpolation: true`.
Values were already interpolated on the first parse, and a `$` still in the
output is meant literally; interpolating again would change it, or fill it from
the reader's own environment.

On Windows, `serialize()` writes `build.context` with `/` separators, and
throws if the context is on a different drive from the compose file.

### Image Descriptors

The `toImageDescriptors()` function converts a composition into descriptors that can be used for image operations:

```typescript
const descriptors = toImageDescriptors(composition);
// Returns array of:
// {
//   serviceName: string,
//   image: string | BuildConfig,
//   contract?: ContractObject  // if service has contract requirement labels
// }
```

## Balena-Specific Features

### Contract Labels

Supports validation of contract requirement labels:
- `io.balena.features.requires.sw.supervisor`: Semver range for Supervisor version
- `io.balena.features.requires.hw.device-type`: Device type slug
- `io.balena.features.requires.arch.sw`: Architecture (`aarch64`, `amd64`, `armv7hf`, etc.)
- `io.balena.features.requires.sw.l4t`: L4T version range

`toImageDescriptors()` also adds a `sw.supervisor` requirement of `>=19.3.0` to
any service that sets `annotations` or `runtime`, so an older Supervisor rejects
the release rather than running it without the field. Likewise, a service that
bind mounts a host path strictly under `/tmp` (e.g. `/tmp/argus_socket:/tmp/argus_socket`)
gets a `sw.supervisor` requirement of `>=19.2.0`, and a warning. A service that
uses the two features gets the `>=19.3.0` requirement only.

Other bind mounts are still rejected. A `/tmp` bind mount is also rejected if it
has an option other than `read_only`, a relative source, or a path that contains `:`.

The `/tmp` check is lexical. The parser and the Supervisor do not resolve
symbolic links, so a link below `/tmp` on the device can point out of `/tmp`.