# Terra Network API tools

This repository contains interactive Node.js scripts for querying Terra LCD data and examining token and account activity. Despite the repository name, it is currently a collection of command-line scripts, not a hosted HTTP API service.

## What is included

- `DAnchor.js` and `DAnchorALLPAGES.js`: transaction and token-analysis script variants using Terra LCD and REST data.
- `Jungle.js`: another Terra transaction-analysis script.
- `temp.js`, `temp1.js`, and `DAnchor (Copy).js`: experimental or earlier script copies.
- `CAtokens.txt`: token metadata used by the scripts.
- `AdminAddresses.txt`, `RegisteredAccounts.txt`, and `ValidatedAddresses.txt`: address and processing-state inputs.
- `BlockchainTestDebug.txt`: captured diagnostic output.
- `DAnchorPrompt.txt`: saved project notes; it is not loaded as runtime configuration.

The scripts use the Terra JavaScript client, Axios, BigNumber, and Base64 packages listed in `package.json`. The package does not currently define npm start scripts.

## Setup

Install a compatible Node.js and npm version, then install the locked dependencies:

```bash
npm ci
```

Run a script directly, for example:

```bash
node DAnchor.js
```

Other scripts can be run with `node <filename>`. Several scripts prompt for input and read or write local text files in the working directory. Review each script's file paths and network endpoints before running it; the variants are not interchangeable.

## Data and security

The text files in this repository include blockchain addresses, transaction identifiers, and diagnostic data. These are not private keys, but they can be used to correlate public on-chain activity. Do not add wallet seed phrases, private keys, API credentials, or personal account data. Treat any locally generated debug output as sensitive before sharing it.

This code is provided as an experimental toolkit. It has no production API server, automated test suite, or guarantee that historical Terra endpoints remain available.
