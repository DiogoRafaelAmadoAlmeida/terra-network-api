'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const readline = require('readline');
const { LCDClient } = require('@terra-money/terra.js');

/*
 * ============================================================
 * Terra Phoenix-1 DAnchor Transaction Monitor
 * ============================================================
 *
 * Chain:
 *   phoenix-1
 *
 * Primary LCD:
 *   https://phoenix-lcd.terra.dev
 *
 * IMPORTANT:
 * The current Cosmos SDK transaction endpoint uses:
 *
 *   ?query=<TENDERMINT QUERY>
 *
 * rather than relying on the old "events" parameter.
 *
 * ============================================================
 */

const CHAIN_ID = 'phoenix-1';

const LCD_ENDPOINTS = [
    'https://phoenix-lcd.terra.dev',
    'https://lcd-terra.tfl.foundation',
    'https://terra-lcd.publicnode.com',
    'https://terra-api.polkachu.com',
    'https://rest.lavenderfive.com:443/terra2'
];

let currentLcdIndex = 0;

/*
 * We keep terra.js for contract queries and tx-by-hash queries.
 * The transaction search itself is performed with axios because
 * this gives us direct control over the current Cosmos REST API.
 */
let terra = createTerraClient(LCD_ENDPOINTS[currentLcdIndex]);

function createTerraClient(url) {
    return new LCDClient({
        URL: url,
        chainID: CHAIN_ID,
        isClassic: false
    });
}

/*
 * ============================================================
 * LOGGING
 * ============================================================
 */

const debugLogFilePath = path.join(__dirname, '..', 'DAnchorDebug.txt');
const priceDebugLogFilePath = path.join(__dirname, '..', 'danchordebug2.txt');

fs.writeFileSync(debugLogFilePath, '', 'utf8');
fs.writeFileSync(priceDebugLogFilePath, '', 'utf8');

const debugLogFile = fs.createWriteStream(debugLogFilePath, {
    flags: 'a'
});

const MAX_LOG_LINES = 1000;

function logToFileAndConsole(message) {
    const logMessage = `[${new Date().toISOString()}] ${message}`;

    console.log(logMessage);

    try {
        let logData = fs.readFileSync(debugLogFilePath, 'utf8')
            .split('\n')
            .filter(Boolean);

        logData.push(logMessage);

        if (logData.length > MAX_LOG_LINES) {
            logData = logData.slice(-MAX_LOG_LINES);
        }

        fs.writeFileSync(
            debugLogFilePath,
            logData.join('\n') + '\n',
            'utf8'
        );
    } catch (error) {
        console.error(
            `[LOGGING ERROR] ${error.message}`
        );
    }
}

function logToPriceDebugFile(message) {
    const logMessage = `[${new Date().toISOString()}] ${message}`;

    console.log(logMessage);

    try {
        fs.appendFileSync(
            priceDebugLogFilePath,
            `${logMessage}\n`,
            'utf8'
        );
    } catch (error) {
        console.error(
            `[PRICE LOGGING ERROR] ${error.message}`
        );
    }
}

/*
 * ============================================================
 * SHUTDOWN
 * ============================================================
 */

let shuttingDown = false;

process.on('SIGINT', () => {
    if (shuttingDown) {
        process.exit(0);
    }

    shuttingDown = true;

    logToFileAndConsole('Gracefully shutting down...');

    try {
        debugLogFile.end();
    } catch (_) {
        // Ignore close errors.
    }

    setTimeout(() => {
        process.exit(0);
    }, 250);
});

/*
 * ============================================================
 * AXIOS
 * ============================================================
 */

const http = axios.create({
    timeout: 15000,
    headers: {
        'User-Agent':
            'DAnchor-Terra-Monitor/1.0',
        'Accept':
            'application/json'
    }
});

/*
 * ============================================================
 * CACHE
 * ============================================================
 *
 * One cache only.
 *
 * Each token gets:
 *
 * {
 *   transactions: Map<txHash, transactionData>,
 *   maxSize: number
 * }
 *
 * Map preserves insertion order, allowing us to remove
 * the oldest cached transaction.
 */

const processedTransactionsCache = {};

function initializeProcessedTransactionsCache(tokenName, pages) {
    if (!processedTransactionsCache[tokenName]) {
        processedTransactionsCache[tokenName] = {
            transactions: new Map(),
            maxSize: Math.max(
                100,
                Number(pages || 1) * 100
            )
        };

        logToFileAndConsole(
            `Initialized cache for ${tokenName} with max size ` +
            `${processedTransactionsCache[tokenName].maxSize}`
        );
    } else {
        /*
         * Increase cache size if user later requests more pages.
         */
        const requestedSize = Math.max(
            100,
            Number(pages || 1) * 100
        );

        if (
            requestedSize >
            processedTransactionsCache[tokenName].maxSize
        ) {
            processedTransactionsCache[tokenName].maxSize =
                requestedSize;

            logToFileAndConsole(
                `Expanded ${tokenName} cache to ` +
                `${requestedSize}`
            );
        }
    }
}

function isTransactionProcessed(tokenName, txHash) {
    if (!processedTransactionsCache[tokenName]) {
        initializeProcessedTransactionsCache(tokenName, 1);
    }

    return processedTransactionsCache[tokenName]
        .transactions
        .has(txHash);
}

function markTransactionProcessed(
    tokenName,
    txHash,
    transactionData,
    pages = 1
) {
    if (!processedTransactionsCache[tokenName]) {
        initializeProcessedTransactionsCache(
            tokenName,
            pages
        );
    }

    const cache =
        processedTransactionsCache[tokenName];

    cache.transactions.set(
        txHash,
        transactionData
    );

    while (
        cache.transactions.size >
        cache.maxSize
    ) {
        const oldestTx =
            cache.transactions.keys().next().value;

        if (!oldestTx) {
            break;
        }

        cache.transactions.delete(oldestTx);

        logToFileAndConsole(
            `Removed oldest transaction ${oldestTx} ` +
            `from ${tokenName} cache`
        );
    }

    logToFileAndConsole(
        `Marked transaction ${txHash} as processed ` +
        `for ${tokenName}`
    );
}

function getValidCachedTransactions(tokenName) {
    const cache =
        processedTransactionsCache[tokenName];

    if (!cache) {
        return [];
    }

    const now = Date.now();
    const valid = [];

    for (
        const [txHash, txData]
        of cache.transactions.entries()
    ) {
        if (!txData || !txData.timestampIso) {
            continue;
        }

        const txTime =
            new Date(txData.timestampIso).getTime();

        if (Number.isNaN(txTime)) {
            continue;
        }

        const ageMinutes =
            (now - txTime) / 60000;

        if (ageMinutes < 60 && ageMinutes >= 0) {
            valid.push(txData);
        }
    }

    return valid;
}

/*
 * ============================================================
 * TOKEN FILE
 * ============================================================
 */

function readTokenFile() {
    logToFileAndConsole(
        'Reading tokens from CAtokens.txt file'
    );

    const filePath =
        path.join(__dirname, 'CAtokens.txt');

    if (!fs.existsSync(filePath)) {
        throw new Error(
            `CAtokens.txt not found at ${filePath}`
        );
    }

    const data =
        fs.readFileSync(filePath, 'utf8');

    const tokens = {};

    data.split(/\r?\n/).forEach(
        (line, index) => {
            const trimmedLine =
                line.replace(/\s+/g, ' ').trim();

            if (!trimmedLine) {
                return;
            }

            const parts =
                trimmedLine.split(' ');

            if (parts.length < 4) {
                logToFileAndConsole(
                    `Skipping invalid token line ${index + 1}: ` +
                    `${trimmedLine}`
                );

                return;
            }

            const [
                tokenName,
                address,
                decimals,
                pairedToken
            ] = parts;

            const parsedDecimals =
                parseInt(decimals, 10);

            if (
                !tokenName ||
                !address ||
                Number.isNaN(parsedDecimals) ||
                !pairedToken
            ) {
                logToFileAndConsole(
                    `Skipping invalid token line ${index + 1}: ` +
                    `${trimmedLine}`
                );

                return;
            }

            tokens[address] = {
                name: tokenName,
                decimals: parsedDecimals,
                pairedToken,
                enabled: true
            };

            logToFileAndConsole(
                `Loaded token ${tokenName} ` +
                `address=${address} ` +
                `decimals=${parsedDecimals} ` +
                `pairedToken=${pairedToken}`
            );
        }
    );

    return tokens;
}

/*
 * ============================================================
 * TOKEN NAME
 * ============================================================
 */

async function getTokenName(
    tokenAddress,
    tokens
) {
    if (!tokenAddress) {
        return 'Unknown';
    }

    if (tokenAddress === 'uluna') {
        return 'LUNA';
    }

    const token = tokens[tokenAddress];

    if (token) {
        return token.name;
    }

    try {
        logToFileAndConsole(
            `Fetching token name dynamically for ` +
            `${tokenAddress}`
        );

        const tokenInfo =
            await terra.wasm.contractQuery(
                tokenAddress,
                {
                    token_info: {}
                }
            );

        return tokenInfo.name || 'Unknown';
    } catch (error) {
        logToFileAndConsole(
            `Could not fetch token name for ` +
            `${tokenAddress}: ${error.message}`
        );

        return 'Unknown';
    }
}

/*
 * ============================================================
 * NUMBER FORMATTING
 * ============================================================
 */

function formatLargeNumber(value) {
    value = Number(value);

    if (!Number.isFinite(value)) {
        return '0';
    }

    if (value >= 1e12) {
        return `${(value / 1e12).toFixed(2)}tn`;
    }

    if (value >= 1e9) {
        return `${(value / 1e9).toFixed(2)}b`;
    }

    if (value >= 1e6) {
        return `${(value / 1e6).toFixed(2)}m`;
    }

    if (
        value > 0 &&
        value < 1e-6
    ) {
        return value.toFixed(15);
    }

    return value.toFixed(6);
}

function parseLargeNumber(value) {
    if (
        value === null ||
        value === undefined
    ) {
        return 0;
    }

    let str =
        String(value)
            .trim()
            .toLowerCase()
            .replace(/[$,]/g, '');

    let multiplier = 1;

    /*
     * Check tn BEFORE t.
     */
    if (str.endsWith('tn')) {
        multiplier = 1e12;
        str = str.slice(0, -2);
    } else if (str.endsWith('b')) {
        multiplier = 1e9;
        str = str.slice(0, -1);
    } else if (str.endsWith('m')) {
        multiplier = 1e6;
        str = str.slice(0, -1);
    }

    const number =
        parseFloat(str);

    if (!Number.isFinite(number)) {
        return 0;
    }

    return number * multiplier;
}

function convertMicroAmount(
    amount,
    tokenName,
    tokens
) {
    const tokenInfo =
        Object.values(tokens).find(
            token => token.name === tokenName
        );

    const decimals =
        tokenInfo
            ? tokenInfo.decimals
            : 6;

    const numericAmount =
        Number(amount);

    if (!Number.isFinite(numericAmount)) {
        return 'N/A';
    }

    if (decimals === 0) {
        return Math.trunc(numericAmount).toString();
    }

    const value =
        numericAmount /
        Math.pow(10, decimals);

    if (
        value > 0 &&
        value < 1e-6
    ) {
        return value.toFixed(15);
    }

    return value
        .toFixed(6)
        .replace(/\.?0+$/, '');
}

function formatNumber(
    value,
    tokenName
) {
    if (tokenName === 'DINHEIROS') {
        return parseInt(value, 10).toString();
    }

    return parseFloat(value)
        .toFixed(6)
        .replace(/\.?0+$/, '');
}

/*
 * ============================================================
 * TIME / ADDRESS
 * ============================================================
 */

function formatTimeAgo(timestamp) {
    const txTime =
        new Date(timestamp).getTime();

    if (Number.isNaN(txTime)) {
        return 'unknown';
    }

    const diffInMs =
        Math.max(0, Date.now() - txTime);

    const diffInDays =
        Math.floor(
            diffInMs /
            (1000 * 60 * 60 * 24)
        );

    const diffInHours =
        Math.floor(
            (diffInMs %
                (1000 * 60 * 60 * 24)) /
            (1000 * 60 * 60)
        );

    const diffInMinutes =
        Math.floor(
            (diffInMs %
                (1000 * 60 * 60)) /
            (1000 * 60)
        );

    if (diffInDays > 0) {
        return `${diffInDays} days ago`;
    }

    if (diffInHours > 0) {
        return `${diffInHours} hours ago`;
    }

    return `${diffInMinutes} minutes ago`;
}

function shortenAddress(address) {
    if (!address) {
        return 'N/A';
    }

    if (address.length <= 10) {
        return address;
    }

    return (
        `${address.slice(0, 4)}...` +
        `${address.slice(-4)}`
    );
}

/*
 * ============================================================
 * GENERIC HTTP RETRY
 * ============================================================
 */

async function retryHttpRequest(
    requestFunction,
    description,
    maxAttempts = 4
) {
    let delay = 2000;

    for (
        let attempt = 1;
        attempt <= maxAttempts;
        attempt++
    ) {
        try {
            return await requestFunction();
        } catch (error) {
            const status =
                error.response?.status;

            const responseData =
                error.response?.data;

            const detail =
                status
                    ? `HTTP ${status} - ${typeof responseData === 'string'
                        ? responseData
                        : JSON.stringify(responseData || '')}`
                    : error.message;

            logToFileAndConsole(
                `${description}: attempt ` +
                `${attempt}/${maxAttempts} failed: ` +
                `${detail}`
            );

            if (
                attempt >= maxAttempts
            ) {
                return null;
            }

            logToFileAndConsole(
                `Retrying in ${delay / 1000} seconds...`
            );

            await new Promise(
                resolve =>
                    setTimeout(
                        resolve,
                        delay
                    )
            );

            delay *= 2;
        }
    }

    return null;
}

/*
 * ============================================================
 * LUNA PRICE
 * ============================================================
 *
 * Binance is used instead of CoinGecko because your CoinGecko
 * requests were being rejected with HTTP 403.
 *
 * Terra LUNA spot pair:
 *
 * LUNAUSDT
 */

async function fetchLunaPrice() {
    const response =
        await retryHttpRequest(
            () =>
                http.get(
                    'https://api.binance.com/api/v3/ticker/price',
                    {
                        params: {
                            symbol: 'LUNAUSDT'
                        }
                    }
                ),
            'Binance LUNA price',
            3
        );

    if (!response) {
        logToFileAndConsole(
            'Failed to fetch LUNA price from Binance.'
        );

        return null;
    }

    const price =
        parseFloat(response.data?.price);

    if (!Number.isFinite(price)) {
        logToFileAndConsole(
            'Binance returned an invalid LUNA price.'
        );

        return null;
    }

    logToFileAndConsole(
        `LUNA price from Binance: ${price}`
    );

    return price;
}

/*
 * ============================================================
 * LCD ENDPOINT MANAGEMENT
 * ============================================================
 */

function getCurrentLcd() {
    return LCD_ENDPOINTS[currentLcdIndex];
}

function switchToNextLcd() {
    if (
        currentLcdIndex <
        LCD_ENDPOINTS.length - 1
    ) {
        currentLcdIndex++;

        const newEndpoint =
            LCD_ENDPOINTS[currentLcdIndex];

        terra =
            createTerraClient(
                newEndpoint
            );

        logToFileAndConsole(
            `Switching LCD to ${newEndpoint}`
        );

        return true;
    }

    return false;
}

function resetLcdEndpoint() {
    currentLcdIndex = 0;

    terra =
        createTerraClient(
            LCD_ENDPOINTS[0]
        );
}

/*
 * ============================================================
 * TRANSACTION QUERY
 * ============================================================
 *
 * IMPORTANT:
 *
 * Current Cosmos SDK uses:
 *
 *   query=wasm._contract_address='...'
 *
 * The old:
 *
 *   events=...
 *
 * parameter is not sufficient on the current endpoint.
 */

function buildContractQuery(contractAddress) {
    /*
     * Terra/Cosmos Tendermint event query.
     *
     * We escape single quotes defensively.
     */
    const safeAddress =
        String(contractAddress)
            .replace(/'/g, "\\'");

    return `wasm._contract_address='${safeAddress}'`;
}

/*
 * Fetch one page of transactions from the current LCD.
 */

async function fetchTransactionPage(
    contractAddress,
    page,
    limit,
    tokenName,
    paginationKey = null
) {
    const query =
        buildContractQuery(
            contractAddress
        );

    const params = {
        query,
        order_by: 'ORDER_BY_DESC',
        page,
        limit
    };

    /*
     * Some older nodes still support pagination.key.
     * We only use it if the server gives us one.
     */
    if (paginationKey) {
        params['pagination.key'] =
            paginationKey;
    }

    const lcd =
        getCurrentLcd();

    logToFileAndConsole(
        `Fetching ${tokenName} page ${page} ` +
        `from ${lcd}`
    );

    logToFileAndConsole(
        `Transaction query: ${query}`
    );

    try {
        const response =
            await http.get(
                `${lcd}/cosmos/tx/v1beta1/txs`,
                {
                    params
                }
            );

        return response.data;

    } catch (error) {
        const status =
            error.response?.status;

        const data =
            error.response?.data;

        const message =
            status
                ? `HTTP ${status} - ${
                    typeof data === 'string'
                        ? data
                        : JSON.stringify(data || '')
                }`
                : error.message;

        logToFileAndConsole(
            `Fetching ${tokenName} page ${page} ` +
            `failed on ${lcd}: ${message}`
        );

        return null;
    }
}

/*
 * ============================================================
 * CHECK AVAILABLE PAGES
 * ============================================================
 *
 * We no longer depend on pagination.total because some public
 * LCD providers don't calculate it for event queries.
 *
 * We request page 1 with limit 100 and determine whether
 * results exist.
 *
 * The user's requested page count is therefore treated as the
 * upper bound, rather than requiring a total-count request.
 */

async function checkAvailablePages(
    contractAddress,
    tokenName = 'Unknown'
) {
    logToFileAndConsole(
        `Checking availability for ${tokenName}`
    );

    /*
     * Try each endpoint until one works.
     */
    for (
        let endpointTry = 0;
        endpointTry < LCD_ENDPOINTS.length;
        endpointTry++
    ) {
        const data =
            await fetchTransactionPage(
                contractAddress,
                1,
                100,
                tokenName
            );

        if (data) {
            const transactions =
                Array.isArray(
                    data.tx_responses
                )
                    ? data.tx_responses
                    : [];

            logToFileAndConsole(
                `${tokenName}: page 1 returned ` +
                `${transactions.length} transaction(s)`
            );

            /*
             * We don't need the total number anymore.
             *
             * Return 1 because the caller only needs to know
             * whether transactions are available. The actual
             * requested number of pages is handled by
             * fetchTransactions().
             */
            return transactions.length > 0
                ? 1
                : 0;
        }

        if (!switchToNextLcd()) {
            break;
        }
    }

    logToFileAndConsole(
        `Could not verify transaction availability ` +
        `for ${tokenName}`
    );

    return 0;
}

/*
 * ============================================================
 * FETCH TRANSACTIONS
 * ============================================================
 *
 * Fetches exactly the number of pages requested by the user,
 * subject to the endpoint having more pages.
 *
 * We use page/limit because the current Phoenix API documents
 * those parameters.
 */

async function fetchTransactions(
    contractAddress,
    pages,
    tokenName
) {
    logToFileAndConsole(
        `Fetching up to ${pages} page(s) for ${tokenName}`
    );

    let allTransactions = [];

    const limit = 100;

    for (
        let page = 1;
        page <= pages;
        page++
    ) {
        let data = null;

        /*
         * Try the current endpoint first.
         *
         * If it fails, move through the fallback list.
         */
        for (
            let endpointTry = 0;
            endpointTry < LCD_ENDPOINTS.length;
            endpointTry++
        ) {
            data =
                await fetchTransactionPage(
                    contractAddress,
                    page,
                    limit,
                    tokenName
                );

            if (data) {
                break;
            }

            if (!switchToNextLcd()) {
                break;
            }
        }

        if (!data) {
            logToFileAndConsole(
                `Could not fetch ${tokenName} page ${page}.`
            );

            break;
        }

        const transactions =
            Array.isArray(
                data.tx_responses
            )
                ? data.tx_responses
                : [];

        if (
            transactions.length === 0
        ) {
            logToFileAndConsole(
                `No transactions found on ` +
                `${tokenName} page ${page}.`
            );

            break;
        }

        allTransactions =
            allTransactions.concat(
                transactions
            );

        logToFileAndConsole(
            `Fetched ${transactions.length} ` +
            `transaction(s) from ${tokenName} ` +
            `page ${page}`
        );

        /*
         * If less than 100 transactions came back,
         * this is normally the final page.
         */
        if (
            transactions.length < limit
        ) {
            logToFileAndConsole(
                `${tokenName}: final page reached.`
            );

            break;
        }
    }

    logToFileAndConsole(
        `Finished ${tokenName}: ` +
        `${allTransactions.length} transaction(s)`
    );

    return allTransactions;
}

/*
 * ============================================================
 * TRANSACTION DETAILS
 * ============================================================
 */

async function fetchTransactionDetails(
    txHash
) {
    return await retryHttpRequest(
        () =>
            http.get(
                `${getCurrentLcd()}/cosmos/tx/v1beta1/txs/${txHash}`
            ),
        `Transaction ${txHash}`,
        3
    );
}

/*
 * ============================================================
 * CONTRACT QUERIES
 * ============================================================
 */

async function fetchTraderHoldings(
    contractAddress,
    senderAddress,
    decimals,
    tokenName
) {
    if (
        !contractAddress ||
        !senderAddress
    ) {
        return 'N/A';
    }

    const response =
        await retryHttpRequest(
            () =>
                terra.wasm.contractQuery(
                    contractAddress,
                    {
                        balance: {
                            address:
                                senderAddress
                        }
                    }
                ),
            `Holdings for ${tokenName}`,
            3
        );

    if (!response) {
        return 'N/A';
    }

    const rawHoldings =
        response.balance;

    if (
        rawHoldings === undefined ||
        rawHoldings === null
    ) {
        return 'N/A';
    }

    return formatLargeNumber(
        Number(rawHoldings) /
        Math.pow(
            10,
            decimals
        )
    );
}

async function fetchTotalSupply(
    contractAddress,
    decimals,
    tokenName
) {
    if (!contractAddress) {
        return 'N/A';
    }

    const response =
        await retryHttpRequest(
            () =>
                terra.wasm.contractQuery(
                    contractAddress,
                    {
                        token_info: {}
                    }
                ),
            `Total supply for ${tokenName}`,
            3
        );

    if (!response) {
        return 'N/A';
    }

    const rawSupply =
        response.total_supply;

    if (
        rawSupply === undefined ||
        rawSupply === null
    ) {
        return 'N/A';
    }

    return formatLargeNumber(
        Number(rawSupply) /
        Math.pow(
            10,
            decimals
        )
    );
}

/*
 * ============================================================
 * PRICE FILES
 * ============================================================
 */

function fetchTokenPrice(
    pairedToken
) {
    const filePath =
        path.join(
            __dirname,
            '..',
            `webpage_content_${pairedToken.toLowerCase()}.txt`
        );

    try {
        if (!fs.existsSync(filePath)) {
            return null;
        }

        const lines =
            fs.readFileSync(
                filePath,
                'utf8'
            ).split(/\r?\n/);

        if (lines.length <= 1) {
            return null;
        }

        const priceLine =
            lines[1].trim();

        const priceMatch =
            priceLine.match(
                /\$([\d.]+)/
            );

        if (
            priceMatch &&
            priceMatch[1]
        ) {
            return parseFloat(
                priceMatch[1]
            );
        }

    } catch (error) {
        logToFileAndConsole(
            `Error fetching token price for ` +
            `${pairedToken}: ${error.message}`
        );
    }

    return null;
}

function fetchPairedTokenPrice(
    pairedTokenName,
    isPoolMode
) {
    const suffix =
        isPoolMode
            ? '_pool'
            : '';

    const filePath =
        path.join(
            __dirname,
            '..',
            `webpage_content_${pairedTokenName.toLowerCase()}${suffix}.txt`
        );

    try {
        if (!fs.existsSync(filePath)) {
            return null;
        }

        const lines =
            fs.readFileSync(
                filePath,
                'utf8'
            ).split(/\r?\n/);

        if (lines.length <= 1) {
            return null;
        }

        const priceLine =
            lines[1].trim();

        const priceMatch =
            priceLine.match(
                /\$([\d.]+)/
            );

        if (
            priceMatch &&
            priceMatch[1]
        ) {
            return parseFloat(
                priceMatch[1]
            );
        }

    } catch (error) {
        logToFileAndConsole(
            `Error fetching paired token price ` +
            `for ${pairedTokenName}: ` +
            `${error.message}`
        );
    }

    return null;
}

/*
 * ============================================================
 * PRICE CALCULATION FROM FILE
 * ============================================================
 */

function calculateTokenPrice(
    tokenName
) {
    logToPriceDebugFile(
        `Starting price calculation for token: ` +
        `${tokenName}`
    );

    const filePath =
        path.join(
            __dirname,
            '..',
            `webpage_content_${tokenName.toLowerCase()}.txt`
        );

    let tokenPrice = 'N/A';

    if (!fs.existsSync(filePath)) {
        logToPriceDebugFile(
            `File for ${tokenName} not found.`
        );

        return tokenPrice;
    }

    const fileContent =
        fs.readFileSync(
            filePath,
            'utf8'
        ).split(/\r?\n/);

    for (
        let i = 0;
        i < fileContent.length;
        i++
    ) {
        const line =
            fileContent[i].trim();

        if (!line) {
            continue;
        }

        if (
            line.includes(tokenName)
        ) {
            const offerAmount =
                fileContent[i + 6]?.trim();

            const receiveAmount =
                fileContent[i + 7]?.trim();

            logToPriceDebugFile(
                `Offer Amount: ${offerAmount}, ` +
                `Receive Amount: ${receiveAmount}`
            );

            if (
                !offerAmount ||
                !receiveAmount
            ) {
                continue;
            }

            const offerParsed =
                parseLargeNumber(
                    offerAmount
                );

            const receiveParsed =
                parseLargeNumber(
                    receiveAmount
                );

            logToPriceDebugFile(
                `Parsed Offer: ${offerParsed}, ` +
                `Parsed Receive: ${receiveParsed}`
            );

            if (
                offerParsed > 0 &&
                receiveParsed > 0
            ) {
                tokenPrice =
                    receiveParsed /
                    offerParsed;

                logToPriceDebugFile(
                    `Calculated Token Price: ` +
                    `${tokenPrice}`
                );

                return tokenPrice < 1e-6
                    ? tokenPrice.toFixed(15)
                    : tokenPrice.toFixed(6);
            }
        }
    }

    return tokenPrice;
}

/*
 * ============================================================
 * LATEST VALID TRANSACTION PRICE
 * ============================================================
 */

async function getLatestValidTransactionPrice(
    tokenName,
    transactions,
    tokens
) {
    const tokenDetails =
        Object.values(tokens)
            .find(
                token =>
                    token.name === tokenName
            );

    if (!tokenDetails) {
        return 'N/A';
    }

    const pairedToken =
        tokenDetails.pairedToken;

    /*
     * Work on a copy so we don't mutate the original array.
     */
    const sortedTransactions =
        [...transactions]
            .sort(
                (a, b) =>
                    new Date(b.timestamp) -
                    new Date(a.timestamp)
            );

    for (
        const tx
        of sortedTransactions
    ) {
        const logs =
            Array.isArray(tx.logs)
                ? tx.logs
                : [];

        for (
            const log
            of logs
        ) {
            const events =
                Array.isArray(log.events)
                    ? log.events
                    : [];

            for (
                const event
                of events
            ) {
                if (
                    event.type !== 'wasm'
                ) {
                    continue;
                }

                const offerAddress =
                    event.attributes
                        ?.find(
                            a =>
                                a.key ===
                                'offer_asset'
                        )
                        ?.value;

                const receiveAddress =
                    event.attributes
                        ?.find(
                            a =>
                                a.key ===
                                'ask_asset'
                        )
                        ?.value;

                const offerName =
                    offerAddress === 'uluna'
                        ? 'LUNA'
                        : await getTokenName(
                            offerAddress,
                            tokens
                        );

                const receiveName =
                    receiveAddress === 'uluna'
                        ? 'LUNA'
                        : await getTokenName(
                            receiveAddress,
                            tokens
                        );

                if (
                    offerName !== pairedToken &&
                    receiveName !== pairedToken
                ) {
                    continue;
                }

                const offerAmount =
                    parseLargeNumber(
                        event.attributes
                            ?.find(
                                a =>
                                    a.key ===
                                    'offer_amount'
                            )
                            ?.value || 0
                    );

                const receiveAmount =
                    parseLargeNumber(
                        event.attributes
                            ?.find(
                                a =>
                                    a.key ===
                                    'return_amount'
                            )
                            ?.value || 0
                    );

                if (
                    offerAmount <= 0 ||
                    receiveAmount <= 0
                ) {
                    continue;
                }

                return (
                    offerAmount /
                    receiveAmount
                ).toFixed(6);
            }
        }
    }

    return 'N/A';
}

/*
 * ============================================================
 * WRITE LUNA FILE
 * ============================================================
 */

async function writeLunaFile() {
    const filePath =
        path.join(
            __dirname,
            '..',
            'webpage_content_luna.txt'
        );

    logToFileAndConsole(
        'Writing data to file for LUNA'
    );

    const lunaPrice =
        await fetchLunaPrice();

    if (
        lunaPrice === null
    ) {
        logToFileAndConsole(
            'Failed to fetch LUNA price.'
        );

        return;
    }

    try {
        fs.writeFileSync(
            filePath,
            `LUNA\n$${lunaPrice.toFixed(6)}\n`,
            'utf8'
        );

        logToFileAndConsole(
            `Successfully wrote LUNA price: ` +
            `$${lunaPrice.toFixed(6)}`
        );

    } catch (error) {
        logToFileAndConsole(
            `Error writing LUNA file: ` +
            `${error.message}`
        );
    }
}

/*
 * ============================================================
 * WRITE TOKEN FILE
 * ============================================================
 */

const lastValidPrice = {};

async function writeToFile(
    tokenName,
    transactions,
    contractAddress,
    tokens,
    isPoolMode,
    pages
) {
    if (tokenName === 'LUNA') {
        await writeLunaFile();
        return;
    }

    const tokenInfo =
        tokens[contractAddress];

    if (!tokenInfo) {
        logToFileAndConsole(
            `No token information found for ` +
            `${contractAddress}`
        );

        return;
    }

    const fileSuffix =
        isPoolMode
            ? '_pool'
            : '';

    const filePath =
        path.join(
            __dirname,
            '..',
            `webpage_content_${tokenName.toLowerCase()}${fileSuffix}.txt`
        );

    logToFileAndConsole(
        `Writing data to file for ` +
        `${tokenName}${fileSuffix}`
    );

    initializeProcessedTransactionsCache(
        tokenName,
        pages
    );

    /*
     * Sort newest first.
     */
    const sortedTransactions =
        [...transactions]
            .sort(
                (a, b) =>
                    new Date(b.timestamp) -
                    new Date(a.timestamp)
            );

    /*
     * Start with cached transactions that are still less
     * than 60 minutes old.
     */
    let fileContent = '';

    const cachedTransactions =
        getValidCachedTransactions(
            tokenName
        );

    if (
        cachedTransactions.length > 0
    ) {
        logToFileAndConsole(
            `Found ${cachedTransactions.length} ` +
            `valid cached transaction(s) for ` +
            `${tokenName}`
        );

        for (
            const txData
            of cachedTransactions
        ) {
            fileContent +=
                `${txData.timestamp}\n` +
                `${txData.actionType}\n` +
                `${tokenName}\n` +
                `${txData.tokenPair}\n` +
                `${txData.buyerHoldings}\n` +
                `${txData.totalSupply}\n` +
                `${formatLargeNumber(txData.offerAmount)}\n` +
                `${formatLargeNumber(txData.receiveAmount)}\n`;

            fileContent +=
                `${shortenAddress(txData.sender)}\n` +
                `https://chainsco.pe/terra2/address/${txData.sender}\n`;

            fileContent +=
                `${shortenAddress(txData.txHash)}\n` +
                `https://chainsco.pe/terra2/tx/${txData.txHash}\n\n`;
        }
    }

    let latestTokenPrice = null;
    let newTransactionsFound = false;

    /*
     * We use this Set to prevent duplicate swap events inside
     * the same transaction.
     */
    const processedSwaps =
        new Set();

    for (
        const tx
        of sortedTransactions
    ) {
        const txHash =
            tx.txhash;

        if (!txHash) {
            continue;
        }

        if (
            isTransactionProcessed(
                tokenName,
                txHash
            )
        ) {
            continue;
        }

        const timestamp =
            formatTimeAgo(
                tx.timestamp
            );

        const sender =
            tx.tx?.body
                ?.messages?.[0]
                ?.sender ||
            tx.tx?.body
                ?.messages?.[0]
                ?.from_address ||
            'Unknown';

        const logs =
            Array.isArray(tx.logs)
                ? tx.logs
                : [];

        let relevantSwapFound =
            false;

        /*
         * IMPORTANT:
         * We no longer use:
         *
         * timestamp.includes('minutes ago')
         *
         * because that was fragile and prevented valid
         * transactions from being processed.
         *
         * Instead, use the actual timestamp.
         */
        const txAgeMinutes =
            (
                Date.now() -
                new Date(tx.timestamp).getTime()
            ) / 60000;

        /*
         * Only process recent transactions for the live
         * swap feed.
         */
        if (
            !Number.isFinite(txAgeMinutes) ||
            txAgeMinutes < 0 ||
            txAgeMinutes >= 60
        ) {
            /*
             * Still mark it as processed so we don't repeatedly
             * inspect old transactions.
             */
            markTransactionProcessed(
                tokenName,
                txHash,
                {
                    txHash,
                    timestamp,
                    timestampIso:
                        tx.timestamp
                },
                pages
            );

            continue;
        }

        for (
            const log
            of logs
        ) {
            const events =
                Array.isArray(log.events)
                    ? log.events
                    : [];

            for (
                const event
                of events
            ) {
                if (
                    event.type !== 'wasm'
                ) {
                    continue;
                }

                const action =
                    event.attributes
                        ?.find(
                            attr =>
                                attr.key ===
                                'action'
                        )
                        ?.value;

                if (
                    action !== 'swap'
                ) {
                    continue;
                }

                const offerAssetAddress =
                    event.attributes
                        ?.find(
                            attr =>
                                attr.key ===
                                'offer_asset'
                        )
                        ?.value;

                const receiveAssetAddress =
                    event.attributes
                        ?.find(
                            attr =>
                                attr.key ===
                                'ask_asset'
                        )
                        ?.value;

                const offerAssetName =
                    offerAssetAddress === 'uluna'
                        ? 'LUNA'
                        : (
                            tokens[
                                offerAssetAddress
                            ]?.name ||
                            await getTokenName(
                                offerAssetAddress,
                                tokens
                            )
                        );

                const receiveAssetName =
                    receiveAssetAddress === 'uluna'
                        ? 'LUNA'
                        : (
                            tokens[
                                receiveAssetAddress
                            ]?.name ||
                            await getTokenName(
                                receiveAssetAddress,
                                tokens
                            )
                        );

                if (
                    offerAssetName !== tokenName &&
                    receiveAssetName !== tokenName
                ) {
                    continue;
                }

                relevantSwapFound =
                    true;

                const offerAmountRaw =
                    event.attributes
                        ?.find(
                            attr =>
                                attr.key ===
                                'offer_amount'
                        )
                        ?.value;

                const receiveAmountRaw =
                    event.attributes
                        ?.find(
                            attr =>
                                attr.key ===
                                'return_amount'
                        )
                        ?.value;

                let offerAmount =
                    convertMicroAmount(
                        offerAmountRaw,
                        offerAssetName,
                        tokens
                    );

                let receiveAmount =
                    convertMicroAmount(
                        receiveAmountRaw,
                        receiveAssetName,
                        tokens
                    );

                if (
                    offerAmount === 'N/A' ||
                    receiveAmount === 'N/A'
                ) {
                    continue;
                }

                /*
                 * BUY:
                 * User receives our token.
                 *
                 * SELL:
                 * User gives our token.
                 */
                const actionType =
                    receiveAssetName === tokenName
                        ? 'BUY'
                        : 'SELL';

                const pairedAssetName =
                    actionType === 'BUY'
                        ? offerAssetName
                        : receiveAssetName;

                const tokenPair =
                    `/${pairedAssetName}`;

                const swapIdentifier =
                    `${txHash}_` +
                    `${offerAmount}_` +
                    `${receiveAmount}_` +
                    `${actionType}`;

                if (
                    processedSwaps.has(
                        swapIdentifier
                    )
                ) {
                    continue;
                }

                processedSwaps.add(
                    swapIdentifier
                );

                newTransactionsFound =
                    true;

                /*
                 * Normalize amounts so:
                 *
                 * BUY:
                 *   tokenAmount = receiveAmount
                 *   pairedAmount = offerAmount
                 *
                 * SELL:
                 *   tokenAmount = offerAmount
                 *   pairedAmount = receiveAmount
                 */
                let tokenAmount;
                let pairedAmount;

                if (
                    actionType === 'BUY'
                ) {
                    tokenAmount =
                        receiveAmount;

                    pairedAmount =
                        offerAmount;
                } else {
                    tokenAmount =
                        offerAmount;

                    pairedAmount =
                        receiveAmount;
                }

                /*
                 * Calculate price in paired-token units.
                 */
                if (
                    pairedAssetName ===
                    tokenInfo.pairedToken &&
                    Number(tokenAmount) > 0 &&
                    Number(pairedAmount) > 0
                ) {
                    let tokenPrice =
                        Number(pairedAmount) /
                        Number(tokenAmount);

                    /*
                     * If the pair itself has a USD price,
                     * convert to USD.
                     */
                    const pairedTokenPrice =
                        fetchPairedTokenPrice(
                            tokenInfo.pairedToken,
                            isPoolMode
                        );

                    if (
                        pairedTokenPrice &&
                        Number.isFinite(
                            pairedTokenPrice
                        )
                    ) {
                        tokenPrice *=
                            pairedTokenPrice;
                    }

                    latestTokenPrice =
                        tokenPrice < 1e-6
                            ? tokenPrice.toFixed(15)
                            : tokenPrice.toFixed(6);
                }

                let buyerHoldings =
                    'N/A';

                let totalSupply =
                    'N/A';

                if (!isPoolMode) {
                    buyerHoldings =
                        await fetchTraderHoldings(
                            contractAddress,
                            sender,
                            tokenInfo.decimals,
                            tokenName
                        );

                    totalSupply =
                        await fetchTotalSupply(
                            contractAddress,
                            tokenInfo.decimals,
                            tokenName
                        );
                }

                const transactionData = {
                    pages,
                    txHash,
                    timestamp,
                    timestampIso:
                        tx.timestamp,
                    actionType,
                    tokenPair,
                    buyerHoldings,
                    totalSupply,
                    offerAmount:
                        tokenAmount,
                    receiveAmount:
                        pairedAmount,
                    sender
                };

                markTransactionProcessed(
                    tokenName,
                    txHash,
                    transactionData,
                    pages
                );

                fileContent +=
                    `${timestamp}\n` +
                    `${actionType}\n` +
                    `${tokenName}\n` +
                    `${tokenPair}\n` +
                    `${buyerHoldings}\n` +
                    `${totalSupply}\n` +
                    `${formatLargeNumber(tokenAmount)}\n` +
                    `${formatLargeNumber(pairedAmount)}\n`;

                fileContent +=
                    `${shortenAddress(sender)}\n` +
                    `https://chainsco.pe/terra2/address/${sender}\n`;

                fileContent +=
                    `${shortenAddress(txHash)}\n` +
                    `https://chainsco.pe/terra2/tx/${txHash}\n\n`;
            }
        }

        /*
         * Even if this transaction did not contain a relevant
         * swap, mark it processed.
         */
        if (
            !isTransactionProcessed(
                tokenName,
                txHash
            )
        ) {
            markTransactionProcessed(
                tokenName,
                txHash,
                {
                    txHash,
                    timestamp,
                    timestampIso:
                        tx.timestamp
                },
                pages
            );
        }

        if (relevantSwapFound) {
            logToFileAndConsole(
                `Processed swap transaction ` +
                `${txHash} for ${tokenName}`
            );
        }
    }

    /*
     * Preserve the last valid price if no new price was found.
     */
    if (
        latestTokenPrice === null
    ) {
        latestTokenPrice =
            lastValidPrice[tokenName] ||
            null;
    }

    if (
        latestTokenPrice !== null &&
        latestTokenPrice !== 'N/A'
    ) {
        lastValidPrice[tokenName] =
            String(latestTokenPrice);
    }

    let headerPrice =
        lastValidPrice[tokenName] ||
        'N/A';

    if (
        headerPrice !== 'N/A' &&
        !String(headerPrice).startsWith('$')
    ) {
        headerPrice =
            `$${headerPrice}`;
    }

    /*
     * Always write the token name and current price header.
     */
    fileContent =
        `${tokenName}\n` +
        `${headerPrice}\n\n` +
        fileContent;

    try {
        fs.writeFileSync(
            filePath,
            fileContent.trim() + '\n',
            'utf8'
        );

        logToFileAndConsole(
            `Successfully wrote ` +
            `${tokenName} data to ${filePath}`
        );

    } catch (error) {
        logToFileAndConsole(
            `Error writing ${filePath}: ` +
            `${error.message}`
        );
    }
}

/*
 * ============================================================
 * MENU
 * ============================================================
 */

async function displayMenu(tokens) {
    console.clear();

    console.log(`
=======================================
        DioAlma Protocol DAnchor
=======================================
www.dioalmaprotocol.pt
Telegram: t.me/dioalmaprotocol

1. With Users' Total Holdings
2. Without Users' Total Holdings (Pool Mode)

Pool Mode is faster because it does not query
individual balances and total supply.

--------------------------------------

3. Toggle Tokens (Enable/Disable tokens)

Please choose an option (1, 2, or 3):
`);

    return new Promise(
        resolve => {
            const rl =
                readline.createInterface({
                    input: process.stdin,
                    output: process.stdout
                });

            rl.question(
                'Enter your choice: ',
                async choice => {
                    choice =
                        choice.trim();

                    if (
                        choice === '3'
                    ) {
                        await toggleCurrencies(
                            tokens
                        );

                        const menuChoice =
                            await displayMenu(
                                tokens
                            );

                        resolve(
                            menuChoice
                        );

                        return;
                    }

                    if (
                        choice === '1' ||
                        choice === '2'
                    ) {
                        rl.close();
                        resolve(choice);
                        return;
                    }

                    console.log(
                        'Invalid choice. ' +
                        'Please select 1, 2, or 3.'
                    );

                    rl.close();

                    resolve(
                        await displayMenu(
                            tokens
                        )
                    );
                }
            );
        }
    );
}

async function toggleCurrencies(tokens) {
    let activeIndex = 0;

    const tokenAddresses =
        Object.keys(tokens);

    if (
        tokenAddresses.length === 0
    ) {
        console.log(
            'No tokens found.'
        );

        return;
    }

    function displayTokenMenu() {
        console.clear();

        console.log(
            'Toggle currencies ' +
            '(X = enabled):\n'
        );

        tokenAddresses.forEach(
            (address, index) => {
                const token =
                    tokens[address];

                const isSelected =
                    index === activeIndex;

                const status =
                    token.enabled
                        ? '[X]'
                        : '[ ]';

                console.log(
                    `${isSelected ? '>' : ' '} ` +
                    `${status} ${token.name}`
                );
            }
        );

        console.log(
            "\nUse arrow keys to navigate, " +
            "'T' to toggle. Press 'B' to go back."
        );
    }

    return new Promise(
        resolve => {
            const rl =
                readline.createInterface({
                    input: process.stdin,
                    output: process.stdout
                });

            function cleanup() {
                try {
                    process.stdin.removeListener(
                        'data',
                        onKeyPress
                    );
                } catch (_) {}

                try {
                    process.stdin.setRawMode(
                        false
                    );
                } catch (_) {}

                try {
                    process.stdin.pause();
                } catch (_) {}

                try {
                    rl.close();
                } catch (_) {}
            }

            function onKeyPress(key) {
                const value =
                    key.toString();

                /*
                 * Up arrow
                 */
                if (
                    value ===
                    '\u001B\u005B\u0041'
                ) {
                    activeIndex =
                        activeIndex > 0
                            ? activeIndex - 1
                            : tokenAddresses.length - 1;

                    displayTokenMenu();
                    return;
                }

                /*
                 * Down arrow
                 */
                if (
                    value ===
                    '\u001B\u005B\u0042'
                ) {
                    activeIndex =
                        activeIndex <
                        tokenAddresses.length - 1
                            ? activeIndex + 1
                            : 0;

                    displayTokenMenu();
                    return;
                }

                /*
                 * Toggle
                 */
                if (
                    value.toLowerCase() ===
                    't'
                ) {
                    const address =
                        tokenAddresses[
                            activeIndex
                        ];

                    tokens[address].enabled =
                        !tokens[address].enabled;

                    displayTokenMenu();
                    return;
                }

                /*
                 * Back
                 */
                if (
                    value.toLowerCase() ===
                    'b'
                ) {
                    cleanup();
                    resolve();
                }
            }

            process.stdin.setRawMode(
                true
            );

            process.stdin.resume();

            process.stdin.on(
                'data',
                onKeyPress
            );

            displayTokenMenu();
        }
    );
}

/*
 * ============================================================
 * ASK FOR NUMBER OF PAGES
 * ============================================================
 */

async function askForPages() {
    console.log(`
=======================================
        Blockchain Transaction Test
=======================================

Each page contains up to 100 transactions.

The program will fetch the most recent
pages requested for each enabled token.

--------------------------------------
`);

    return new Promise(
        resolve => {
            const rl =
                readline.createInterface({
                    input: process.stdin,
                    output: process.stdout
                });

            rl.question(
                'Enter the number of pages (1 or more): ',
                input => {
                    const pages =
                        parseInt(
                            input.trim(),
                            10
                        );

                    rl.close();

                    if (
                        Number.isInteger(pages) &&
                        pages > 0
                    ) {
                        logToFileAndConsole(
                            `User selected ${pages} ` +
                            `page(s) per token`
                        );

                        resolve(pages);
                        return;
                    }

                    console.log(
                        'Invalid input. ' +
                        'Please enter a number greater than 0.'
                    );

                    resolve(
                        askForPages()
                    );
                }
            );
        }
    );
}

/*
 * ============================================================
 * MAIN
 * ============================================================
 */

async function main() {
    const tokens =
        readTokenFile();

    const choice =
        await displayMenu(tokens);

    const isPoolMode =
        choice === '2';

    logToFileAndConsole(
        `Running in ${
            isPoolMode
                ? 'Pool Mode'
                : 'Standard Mode'
        }`
    );

    const userDefinedPages =
        await askForPages();

    logToFileAndConsole(
        `Using ${userDefinedPages} page(s) per token`
    );

    /*
     * Make sure we start with the official Terra endpoint.
     */
    resetLcdEndpoint();

    logToFileAndConsole(
        `Primary Terra Phoenix LCD: ` +
        `${getCurrentLcd()}`
    );

    /*
     * Infinite monitoring loop.
     */
    while (!shuttingDown) {
        /*
         * ----------------------------------------------------
         * LUNA
         * ----------------------------------------------------
         */
        await writeLunaFile();

        /*
         * ----------------------------------------------------
         * TOKENS
         * ----------------------------------------------------
         *
         * We intentionally process tokens sequentially.
         *
         * The old Promise.all() could cause several public LCD
         * endpoints to be hit simultaneously, increasing the
         * chance of 500/520/rate-limit failures.
         */
        for (
            const [
                contractAddress,
                tokenInfo
            ]
            of Object.entries(tokens)
        ) {
            if (
                shuttingDown ||
                !tokenInfo.enabled
            ) {
                continue;
            }

            logToFileAndConsole(
                `Starting ${tokenInfo.name}...`
            );

            /*
             * Fetch the requested pages directly.
             *
             * We no longer need checkAvailablePages().
             *
             * This avoids the old "count total pages" request
             * which was one of the things triggering endpoint
             * failures.
             */
            const transactions =
                await fetchTransactions(
                    contractAddress,
                    userDefinedPages,
                    tokenInfo.name
                );

            if (
                transactions.length === 0
            ) {
                logToFileAndConsole(
                    `No transactions returned for ` +
                    `${tokenInfo.name}`
                );
            }

            await writeToFile(
                tokenInfo.name,
                transactions,
                contractAddress,
                tokens,
                isPoolMode,
                userDefinedPages
            );
        }

        /*
         * Update LUNA after token processing as well.
         */
        await writeLunaFile();

        logToFileAndConsole(
            'Completed one cycle, ' +
            'starting again...'
        );

        /*
         * Small delay prevents a tight infinite loop if an
         * endpoint returns no data.
         */
        await new Promise(
            resolve =>
                setTimeout(
                    resolve,
                    2000
                )
        );
    }
}

/*
 * ============================================================
 * START
 * ============================================================
 */

main().catch(error => {
    logToFileAndConsole(
        `Unhandled error in main: ${
            error?.stack ||
            error?.message ||
            error
        }`
    );

    process.exitCode = 1;
});

/*
 * ============================================================
 * EXPORTS
 * ============================================================
 */

module.exports = {
    calculateTokenPrice,
    logToPriceDebugFile
};

