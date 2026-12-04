const fs = require('fs');
const path = require('path');
const axios = require('axios');
const readline = require('readline');
const { LCDClient } = require('@terra-money/terra.js');

// Set up the LCDClient for Phoenix network
const terra = new LCDClient({
    URL: 'https://phoenix-lcd.terra.dev',
    chainID: 'phoenix-1',
});

// Cache to avoid reprocessing transactions
const processedTxHashes = {};

// Debug log file path for richer logs
const debugLogFilePath = path.join(__dirname, '..', 'DAnchorDebug.txt');

// Clear the debug log file on each run
fs.writeFileSync(debugLogFilePath, '', 'utf8');

// Create a write stream for the debug log file
const debugLogFile = fs.createWriteStream(debugLogFilePath, { flags: 'a' });

// Maximum number of lines allowed in the log file during a single run
const MAX_LOG_LINES = 1000;

// Function to log to both console and debug file
function logToFileAndConsole(message) {
    const logMessage = `[${new Date().toISOString()}] ${message}`;
    console.log(logMessage);

    // Read the current file content into an array of lines
    let logData = fs.readFileSync(debugLogFilePath, 'utf8').split('\n');

    // Append the new log message
    logData.push(logMessage);

    // If log exceeds the maximum line count, trim the oldest lines
    if (logData.length > MAX_LOG_LINES) {
        logData = logData.slice(logData.length - MAX_LOG_LINES); // Keep only the last 1000 lines
    }

    // Write the updated log data back to the file
    fs.writeFileSync(debugLogFilePath, logData.join('\n'), 'utf8');
}


process.on('SIGINT', () => {
    logToFileAndConsole('Gracefully shutting down...');
    debugLogFile.end();  // Close the log file stream
    process.exit();      // Exit the program
});

// Helper function to initialize cache for each token with a fixed size based on pages
function initializeProcessedTxHashes(tokenName, pages) {
    if (!processedTxHashes[tokenName]) {
        processedTxHashes[tokenName] = {
            transactions: new Set(),  // Initialize as a Set to avoid duplicates
            maxSize: pages * 100 || 100  // Set max cache size dynamically, default to 100 if 'pages' is missing
        };
    }
    logToFileAndConsole(`Initialized cache for processed transactions for ${tokenName} with max size ${processedTxHashes[tokenName].maxSize}`);
}

function isTransactionProcessed(tokenName, txHash) {
    // Initialize cache if not present
    if (!processedTxHashes[tokenName]) {
        initializeProcessedTxHashes(tokenName, 1); // Initialize with default cache size
    }
    return processedTxHashes[tokenName].transactions.has(txHash);
}

function markTransactionProcessed(tokenName, txHash, pages) {
    // Ensure the cache is initialized before marking transactions
    if (!processedTransactionsCache[tokenName]) {
        initializeProcessedTransactionsCache(tokenName, pages);
    }

    // Add the transaction hash to the cache
    processedTransactionsCache[tokenName].transactions.add(txHash);

    // Ensure cache does not exceed the maximum size
    while (processedTransactionsCache[tokenName].transactions.size > processedTransactionsCache[tokenName].maxSize) {
        const oldestTx = processedTransactionsCache[tokenName].transactions.values().next().value;
        processedTransactionsCache[tokenName].transactions.delete(oldestTx);
        logToFileAndConsole(`Removed oldest transaction ${oldestTx} from ${tokenName} cache`);
    }

    logToFileAndConsole(`Marked transaction ${txHash} as processed for ${tokenName}`);
}

function readTokenFile() {
    logToFileAndConsole('Reading tokens from CAtokens.txt file');
    const filePath = path.join(__dirname, 'CAtokens.txt');
    const data = fs.readFileSync(filePath, 'utf8');
    
    const tokens = {};
    data.split('\n').forEach((line, index) => {
        const trimmedLine = line.replace(/\s+/g, ' ').trim();
        if (!trimmedLine) {
            logToFileAndConsole(`Skipping empty line at index ${index}`);
            return;
        }

        const [tokenName, address, decimals, pairedToken] = trimmedLine.split(' ');

        if (!tokenName || !address || !decimals || !pairedToken) {
            logToFileAndConsole(`Skipping invalid token line at index ${index}: ${trimmedLine}`);
            return;
        }

        tokens[address] = { name: tokenName, decimals: parseInt(decimals), pairedToken, enabled: true };
        logToFileAndConsole(`Loaded token ${tokenName} with address ${address}, decimals ${decimals}, and paired token ${pairedToken}`);
    });
    return tokens;
}

// Function to get token name from the token address
async function getTokenName(tokenAddress, tokens) {
    const token = tokens[tokenAddress];
    
    if (token) {
        return token.name;
    } else {
        // Fallback to fetching the token name from the blockchain if not found in the token list
        try {
            logToFileAndConsole(`Fetching token name dynamically for address ${tokenAddress}`);
            const tokenInfo = await terra.wasm.contractQuery(tokenAddress, {
                token_info: {},
            });
            return tokenInfo.name || 'Unknown';
        } catch (error) {
            logToFileAndConsole(`Error fetching token name for address ${tokenAddress}: ${error.message}`);
            return 'Unknown';
        }
    }
}

// Function to fetch LUNA price from CoinGecko with better error handling
async function fetchLunaPrice() {
    try {
        const apiCallFunction = async () => {
            const response = await axios.get('https://api.coingecko.com/api/v3/simple/price?ids=terra-luna-2&vs_currencies=usd');
            logToFileAndConsole(`LUNA price fetched: ${response.data['terra-luna-2'].usd}`);
            return response.data['terra-luna-2'].usd;
        };
        return await retryApiCall(apiCallFunction); // Retry logic in case of failure
    } catch (error) {
        logToFileAndConsole(`Error fetching LUNA price: ${error.message}`);
        return null; // Return null if an error occurs
    }
}

function formatLargeNumber(value) {
    value = parseFloat(value);
    if (value >= 1e12) {
        return `${(value / 1e12).toFixed(2)}tn`;  // Trillions
    } else if (value >= 1e9) {
        return `${(value / 1e9).toFixed(2)}b`;    // Billions
    } else if (value >= 1e6) {
        return `${(value / 1e6).toFixed(2)}m`;    // Millions
    } else if (value < 1e-6) {
        return value.toFixed(15);  // For extremely small values like ESCUDOS
    } else {
        return value.toFixed(6);  // Standard format for smaller numbers
    }
}

function convertMicroAmount(amount, tokenName, tokens) {
    const tokenInfo = Object.values(tokens).find(token => token.name === tokenName);
    const decimals = tokenInfo ? tokenInfo.decimals : 6; // Default to 6 decimals if not found

    logToFileAndConsole(`Converting ${amount} for token ${tokenName} with decimals: ${decimals}`);

    if (decimals === 0) {
        // For tokens like DINHEIROS (0 decimals), return the amount as a whole number (removing 6 micro units)
        return parseInt(amount).toString();
    } else {
        // For other tokens with decimals (e.g., 6 decimals), divide the micro amount by 10^decimals
        const value = parseInt(amount) / Math.pow(10, decimals);
        if (value < 1e-6) {
            // Use higher precision for very small values (like ESCUDOS)
            return value.toFixed(15); // Ensures we retain very small values properly
        }
        return value.toFixed(6); // Return formatted value with 6 decimal places for normal values
    }
}

// Function to fetch transaction details
async function fetchTransactionDetails(txHash) {
    const apiCallFunction = async () => {
        return await terra.tx.txInfo(txHash);
    };
    return await retryApiCall(apiCallFunction);
}

async function fetchTraderHoldings(contractAddress, senderAddress, decimals, tokenName) {
    const apiCallFunction = async () => {
        const response = await terra.wasm.contractQuery(contractAddress, {
            balance: { address: senderAddress }
        });
        return response.balance;
    };
    const rawHoldings = await retryApiCall(apiCallFunction, tokenName, 1);
    return rawHoldings ? formatLargeNumber(rawHoldings / Math.pow(10, decimals)) : 'N/A'; // Convert to human-readable form
}

async function fetchTotalSupply(contractAddress, decimals, tokenName) {
    const apiCallFunction = async () => {
        const response = await terra.wasm.contractQuery(contractAddress, {
            token_info: {}
        });
        return response.total_supply;
    };
    const rawSupply = await retryApiCall(apiCallFunction, tokenName, 1);
    return rawSupply ? formatLargeNumber(rawSupply / Math.pow(10, decimals)) : 'N/A';
}

// Ensure consistent use of caches
function addTransactionToCache(tokenName, txHash, transactionData) {
    if (!processedTransactionsCache[tokenName]) {
        initializeProcessedTransactionsCache(tokenName, transactionData.pages); // Initialize cache if missing
    }

    // Add the new transaction data
    processedTransactionsCache[tokenName].transactions.add(txHash);

    // If cache size exceeds the limit, remove oldest transactions
    if (processedTransactionsCache[tokenName].transactions.size > processedTransactionsCache[tokenName].maxSize) {
        const oldestTx = processedTransactionsCache[tokenName].transactions.values().next().value;
        processedTransactionsCache[tokenName].transactions.delete(oldestTx);
        logToFileAndConsole(`Removed oldest processed transaction ${oldestTx} for ${tokenName}`);
    }
}

// Function to format time like in lunaHook.js
function formatTimeAgo(timestamp) {
    const now = new Date();
    const txTime = new Date(timestamp);
    const diffInMs = now - txTime;
    const diffInDays = Math.floor(diffInMs / (1000 * 60 * 60 * 24));
    const diffInHours = Math.floor((diffInMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const diffInMinutes = Math.floor((diffInMs % (1000 * 60 * 60)) / (1000 * 60));

    if (diffInDays > 0) {
        return `${diffInDays} days ago`;
    } else if (diffInHours > 0) {
        return `${diffInHours} hours ago`;
    } else {
        return `${diffInMinutes} minutes ago`;
    }
}

// Function to format addresses and transaction hashes (shortened format)
function shortenAddress(address) {
    return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function formatNumber(value, tokenName) {
    if (tokenName === 'DINHEIROS') {
        return parseInt(value).toString();  // DINHEIROS is indivisible, no decimals
    }
    return parseFloat(value).toFixed(6).replace(/\.?0+$/, ''); // Remove trailing zeros for other tokens
}

// New danchordebug2.txt logging system for price calculations
const priceDebugLogFilePath = path.join(__dirname, '..', 'danchordebug2.txt');

// Clear the danchordebug2.txt log file on each run
fs.writeFileSync(priceDebugLogFilePath, '', 'utf8');

// Function to log exclusively to danchordebug2.txt
function logToPriceDebugFile(message) {
    const logMessage = `[${new Date().toISOString()}] ${message}`;
    console.log(logMessage);  // Optional: log to console as well
    fs.appendFileSync(priceDebugLogFilePath, `${logMessage}\n`, 'utf8');
}


// Helper function to parse large numbers
function parseLargeNumber(value) {
    value = value.toString().toLowerCase().replace('$', ''); // Strip dollar sign
    let multiplier = 1;

    if (value.endsWith('m')) {
        multiplier = 1e6;
        value = value.slice(0, -1);
    } else if (value.endsWith('b')) {
        multiplier = 1e9;
        value = value.slice(0, -1);
    } else if (value.endsWith('tn')) {
        multiplier = 1e12;
        value = value.slice(0, -2);
    }

    const numValue = parseFloat(value);
    if (isNaN(numValue)) {
        return 0;
    }
    return numValue * multiplier;
}

// Function to calculate the token price from the file content
function calculateTokenPrice(tokenName) {
    logToPriceDebugFile(`Starting price calculation for token: ${tokenName}`);

    const filePath = path.join(__dirname, '..', `webpage_content_${tokenName.toLowerCase()}.txt`);
    let tokenPrice = 'N/A';

    if (fs.existsSync(filePath)) {
        const fileContent = fs.readFileSync(filePath, 'utf8').split('\n');
        logToPriceDebugFile(`File found for ${tokenName}, processing...`);

        // Variables to store the most recent valid offer and receive amounts
        let offerAmount = null;
        let receiveAmount = null;

        // Loop through the file lines and extract offerAmount and receiveAmount from relevant transactions
        for (let i = 0; i < fileContent.length; i++) {
            const line = fileContent[i].trim();
            if (!line) continue;  // Skip empty lines

            // Detect relevant transaction details (e.g., look for lines that mention the token)
            if (line.includes(tokenName)) {
                offerAmount = fileContent[i + 6]?.trim();  // This is where the offer amount typically appears
                receiveAmount = fileContent[i + 7]?.trim();  // This is where the receive amount typically appears

                logToPriceDebugFile(`Offer Amount: ${offerAmount}, Receive Amount: ${receiveAmount}`);

                // Parse the amounts if they exist
                if (offerAmount && receiveAmount) {
                    const offerAmountParsed = parseLargeNumber(offerAmount);
                    const receiveAmountParsed = parseLargeNumber(receiveAmount);

                    // Log parsed amounts
                    logToPriceDebugFile(`Parsed Offer Amount: ${offerAmountParsed}, Parsed Receive Amount: ${receiveAmountParsed}`);

                    // Check that parsed values are valid numbers and calculate the price
                    if (!isNaN(offerAmountParsed) && !isNaN(receiveAmountParsed) && offerAmountParsed > 0) {
                        tokenPrice = receiveAmountParsed / offerAmountParsed;
                        logToPriceDebugFile(`Calculated Token Price: ${tokenPrice}`);
                        return tokenPrice.toFixed(6);  // Display price with 6 decimal places
                    }
                }
            }
        }
    } else {
        logToPriceDebugFile(`File for ${tokenName} not found.`);
    }

    logToPriceDebugFile(`Returning price: ${tokenPrice}`);
    return tokenPrice;
}



module.exports = {
    calculateTokenPrice,
    logToPriceDebugFile
};

function fetchTokenPrice(pairedToken) {
    const filePath = path.join(__dirname, '..', `webpage_content_${pairedToken.toLowerCase()}.txt`);
    
    try {
        if (fs.existsSync(filePath)) {
            const fileContent = fs.readFileSync(filePath, 'utf8');
            const lines = fileContent.split('\n');
            
            // The price should be on the second line in the format "$<price>"
            if (lines.length > 1) {
                const priceLine = lines[1].trim();	
                const priceMatch = priceLine.match(/\$([\d\.]+)/);
                
                if (priceMatch && priceMatch[1]) {
                    return parseFloat(priceMatch[1]);
                }
            }
        }
    } catch (error) {
        logToFileAndConsole(`Error fetching token price for ${pairedToken}: ${error.message}`);
    }
    
    return null;
}

async function retryApiCall(apiCallFunction, tokenName = 'Unknown', page = 1, retryCount = 2) {
    let delay = 2000; // Start with a 2-second delay

    for (let i = 0; i < retryCount; i++) {
        try {
            return await apiCallFunction();
        } catch (error) {
            logToFileAndConsole(`Attempt ${i + 1} failed with error: ${error.message} for ${tokenName} on page ${page}`);
            if (i < retryCount - 1) {
                logToFileAndConsole(`Retrying after ${delay / 1000} seconds...`);
                await new Promise(resolve => setTimeout(resolve, delay)); // Wait before retrying
                delay *= 2; // Exponential backoff: double the delay for each retry
            } else {
                logToFileAndConsole(`All retries failed for ${tokenName} on page ${page}. Restarting from page 1...`);
                return null; // Final failure, returning null
            }
        }
    }
}

async function fetchTransactions(contractAddress, pages, tokenName) {
    logToFileAndConsole(`Fetching up to the last ${pages} pages for contract ${contractAddress}`);

    let allTransactions = [];
    let nextKey = null;

    // Call the API to check the latest available pages
    const latestPages = await checkAvailablePages(contractAddress);

    // If the number of pages has changed, update it
    if (latestPages !== pages) {
        pages = latestPages;
        logToFileAndConsole(`Number of pages has changed, updated to ${pages} pages.`);
    }

    for (let page = 1; page <= pages; page++) {
        logToFileAndConsole(`Fetching page ${page}...`);

        const params = {
            'events': `wasm._contract_address='${contractAddress}'`,
            'order_by': 'ORDER_BY_DESC',
        };

        if (nextKey) {
            params['pagination.key'] = nextKey;
        }

        const response = await retryApiCall(() => axios.get('https://phoenix-lcd.terra.dev/cosmos/tx/v1beta1/txs', { params }), tokenName, page);

        if (response && response.data && response.data.tx_responses && response.data.tx_responses.length > 0) {
            allTransactions = allTransactions.concat(response.data.tx_responses);
            logToFileAndConsole(`Fetched ${response.data.tx_responses.length} transactions from page ${page}`);

            // Safely check if pagination and next_key exist
            nextKey = response.data.pagination?.next_key || null;

            if (!nextKey) {
                logToFileAndConsole(`No more pages to fetch.`);
                break; // No more pages
            }
        } else {
            logToFileAndConsole(`No transactions found on page ${page}, stopping.`);
            break; // Stop if no transactions are found
        }
    }

    logToFileAndConsole(`Finished fetching pages. Total transactions fetched: ${allTransactions.length}`);
    return allTransactions;
}

async function checkAvailablePages(contractAddress) {
    logToFileAndConsole(`Checking the number of available pages for contract ${contractAddress}`);

    const params = {
        'events': `wasm._contract_address='${contractAddress}'`,
        'order_by': 'ORDER_BY_DESC',
        'pagination.limit': 100, // Setting limit to the maximum per page for efficiency
    };

    try {
        const response = await axios.get('https://phoenix-lcd.terra.dev/cosmos/tx/v1beta1/txs', { params });

        if (response && response.data && response.data.pagination) {
            const totalTransactions = parseInt(response.data.pagination.total);
            const totalPages = Math.ceil(totalTransactions / 100); // 100 transactions per page
            logToFileAndConsole(`Total transactions: ${totalTransactions}. Total available pages: ${totalPages}`);
            return totalPages;
        }
    } catch (error) {
        logToFileAndConsole(`Error fetching the number of pages: ${error.message}`);
    }

    return 1; // Return at least 1 page if we can't determine the total
}


async function getLatestValidTransactionPrice(tokenName, transactions, tokens) {
    let validTransactionPrice = 'N/A';
    const tokenDetails = Object.values(tokens).find(token => token.name === tokenName);

    if (!tokenDetails) {
        return validTransactionPrice;
    }

    const pairedTokenFromFile = tokenDetails.pairedToken;

    // Loop through the transactions to find the most recent valid one
    for (const tx of transactions.reverse()) {  // Start from the most recent transaction
        const events = tx.logs[0].events;

        for (const event of events) {
            if (event.type === 'wasm') {
                const offerAssetAddress = event.attributes.find(a => a.key === 'offer_asset')?.value;
                const receiveAssetAddress = event.attributes.find(a => a.key === 'ask_asset')?.value;

                const offerAssetName = offerAssetAddress === 'uluna' ? 'LUNA' : await getTokenName(offerAssetAddress, tokens);
                const receiveAssetName = receiveAssetAddress === 'uluna' ? 'LUNA' : await getTokenName(receiveAssetAddress, tokens);

                // Check the pairing rules
                if (pairedTokenFromFile) {
                    if (receiveAssetName === pairedTokenFromFile || offerAssetName === pairedTokenFromFile) {
                        // Calculate the price based on the transaction
                        const offerAmount = parseLargeNumber(event.attributes.find(a => a.key === 'offer_amount')?.value || 0);
                        const receiveAmount = parseLargeNumber(event.attributes.find(a => a.key === 'return_amount')?.value || 0);

                        if (receiveAmount > 0) {
                            validTransactionPrice = (offerAmount / receiveAmount).toFixed(6);
                        }
                        return validTransactionPrice;
                    }
                } else if (tokens[receiveAssetName] || tokens[offerAssetName]) {
                    // If no paired token, check if the paired token exists in the token list
                    const offerAmount = parseLargeNumber(event.attributes.find(a => a.key === 'offer_amount')?.value || 0);
                    const receiveAmount = parseLargeNumber(event.attributes.find(a => a.key === 'return_amount')?.value || 0);

                    if (receiveAmount > 0) {
                        validTransactionPrice = (offerAmount / receiveAmount).toFixed(6);
                    }
                    return validTransactionPrice;
                }
            }
        }
    }

    return validTransactionPrice;
}

function fetchPairedTokenPrice(pairedTokenName, isPoolMode) {
    const fileSuffix = isPoolMode ? '_pool' : ''; // Use _pool suffix if in pool mode
    const filePath = path.join(__dirname, '..', `webpage_content_${pairedTokenName.toLowerCase()}${fileSuffix}.txt`);
    
    try {
        if (fs.existsSync(filePath)) {
            const fileContent = fs.readFileSync(filePath, 'utf8');
            const lines = fileContent.split('\n');
            
            // The price should be on the second line in the format "$<price>"
            if (lines.length > 1) {
                const priceLine = lines[1].trim();	
                const priceMatch = priceLine.match(/\$([\d\.]+)/);
                
                if (priceMatch && priceMatch[1]) {
                    return parseFloat(priceMatch[1]);
                }
            }
        }
    } catch (error) {
        logToFileAndConsole(`Error fetching paired token price for ${pairedTokenName}: ${error.message}`);
    }
    
    return null;
}

// Function to ask the operator how many pages they want to search
async function askForPages() {
    console.log(`
        =======================================
                Blockchain Transaction Test
        =======================================
        Note: Each page contains up to 100 transactions.
              Fetching 1 page will take approximately 1 second.
              More pages increase load time.
              
        --------------------------------------

        Please enter how many of the last pages you want to search:
    `);

    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        rl.question('Enter the number of pages (1 or more): ', (input) => {
            const pages = parseInt(input);
            if (!isNaN(pages) && pages > 0) {
                rl.close();
                resolve(pages);
            } else {
                console.log('Invalid input. Please enter a number greater than 0.');
                rl.close();
                resolve(askForPages()); // Re-prompt if invalid input
            }
        });
    });
}

const processedTransactionsCache = {};  // Cache to hold processed transactions

function initializeProcessedTransactionsCache(tokenName, pages) {
    if (!processedTransactionsCache[tokenName]) {
        processedTransactionsCache[tokenName] = {
            transactions: new Set(),  // Using a Set to store transactions and avoid duplicates
            maxSize: pages * 100  // Adjust the cache size based on pages
        };
        logToFileAndConsole(`Initialized cache for ${tokenName} with max size ${processedTransactionsCache[tokenName].maxSize}`);
    }
}

// Retrieve all transactions that are still "minutes ago" from the cache
function getValidCachedTransactions(tokenName) {
    const now = new Date();
    // Convert the Set to an array using Array.from() to use array methods like filter
    return Array.from(processedTransactionsCache[tokenName]?.transactions || []).filter(tx => {
        const txTime = new Date(tx.timestamp);
        const diffInMinutes = Math.floor((now - txTime) / (1000 * 60));
        return diffInMinutes < 60;  // Keep only those that are still within 60 minutes
    });
}

let lastValidPrice = {}; // Make it an object to store last valid price for each token

async function writeToFile(tokenName, transactions, contractAddress, tokens, isPoolMode, pages) {
    const fileSuffix = isPoolMode ? '_pool' : '';
    const filePath = path.join(__dirname, '..', `webpage_content_${tokenName.toLowerCase()}${fileSuffix}.txt`);

    logToFileAndConsole(`Writing data to file for ${tokenName}${fileSuffix}`);

    let currentPrice = 'N/A';

    // Handle LUNA price fetching
    if (tokenName === 'LUNA') {
        const lunaPrice = await fetchLunaPrice();
        if (lunaPrice) {
            fs.writeFileSync(filePath, `LUNA\n$${lunaPrice.toFixed(6)}\n`, 'utf8');
            logToFileAndConsole(`Successfully written LUNA price: $${lunaPrice.toFixed(6)}`);
        } else {
            logToFileAndConsole('Failed to fetch LUNA price.');
        }
        return;
    }

    let mostRecentTransaction = true;
    let latestTokenPrice = null;
    let newTransactionsFound = false;

    // Sort transactions by timestamp (newest first)
    transactions.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    logToFileAndConsole(`Processing ${transactions.length} transactions for ${tokenName}`);

    let fileContent = '';  // Reset the content each cycle
    const processedSwaps = new Set();  // Ensure no duplicate swaps are recorded

    // Write cached transactions that are still valid (less than 60 minutes old)
    const cachedTransactions = getValidCachedTransactions(tokenName);
    if (cachedTransactions.length > 0) {
        logToFileAndConsole(`Found ${cachedTransactions.length} valid cached transactions for ${tokenName}`);
        for (const cachedTx of cachedTransactions) {
            const txData = cachedTx.data;
            fileContent += `${txData.timestamp}\n${txData.actionType}\n${tokenName}\n${txData.tokenPair}\n${txData.buyerHoldings}\n${txData.totalSupply}\n${formatLargeNumber(txData.offerAmount)}\n${formatLargeNumber(txData.receiveAmount)}\n`;
            fileContent += `${shortenAddress(txData.sender)}\nhttps://chainsco.pe/terra2/address/${txData.sender}\n`;
            fileContent += `${shortenAddress(txData.txHash)}\nhttps://chainsco.pe/terra2/tx/${txData.txHash}\n\n`;
        }
    }

    // Process new transactions and add them to the cache
    for (const tx of transactions) {
        const txHash = tx.txhash;

        // Check if transaction is already processed
        if (isTransactionProcessed(tokenName, txHash)) {
            logToFileAndConsole(`Transaction ${txHash} already processed for ${tokenName}`);

            // Update the timestamp for tracking purposes even though we skip processing
            const timestamp = formatTimeAgo(tx.timestamp);
            logToFileAndConsole(`Updated timestamp for already processed transaction ${txHash}: ${timestamp}`);
            
            continue;  // Skip reprocessing, no conversion or further logic
        }

        const timestamp = formatTimeAgo(tx.timestamp);
        const sender = tx.tx.body.messages[0].sender;
        const events = tx.logs[0].events;
        let isSwap = false;
        let relevantSwapFound = false;

        for (const event of events) {
            if (event.type === 'wasm') {
                for (const attr of event.attributes) {
                    if (attr.key === 'action' && attr.value === 'swap' && timestamp.includes('minutes ago')) {
                        isSwap = true;

                        const offerAssetAddress = event.attributes.find(a => a.key === 'offer_asset')?.value;
                        const receiveAssetAddress = event.attributes.find(a => a.key === 'ask_asset')?.value;

                        const offerAssetName = offerAssetAddress === 'uluna' ? 'LUNA' : tokens[offerAssetAddress]?.name || 'Unknown';
                        const receiveAssetName = receiveAssetAddress === 'uluna' ? 'LUNA' : tokens[receiveAssetAddress]?.name || 'Unknown';

                        if (offerAssetName !== tokenName && receiveAssetName !== tokenName) {
                            continue;  // Skip non-relevant swaps
                        }

                        relevantSwapFound = true;

                        const offerAmountAttr = event.attributes.find(a => a.key === 'offer_amount');
                        const receiveAmountAttr = event.attributes.find(a => a.key === 'return_amount');

                        let offerAmount = offerAmountAttr ? convertMicroAmount(offerAmountAttr.value, offerAssetName, tokens) : 'N/A';
                        let receiveAmount = receiveAmountAttr ? convertMicroAmount(receiveAmountAttr.value, receiveAssetName, tokens) : 'N/A';

                        const actionType = (receiveAssetName === tokenName) ? 'BUY' : 'SELL';
                        const tokenPair = `/${receiveAssetName === tokenName ? offerAssetName : receiveAssetName}`;

                        const swapIdentifier = `${txHash}_${offerAmount}_${receiveAmount}_${actionType}`;
                        if (!processedSwaps.has(swapIdentifier)) {
                            newTransactionsFound = true;

                            if (actionType === 'BUY') {
                                [offerAmount, receiveAmount] = [receiveAmount, offerAmount];
                            }

                            if (mostRecentTransaction && (receiveAssetName === tokens[contractAddress].pairedToken || offerAssetName === tokens[contractAddress].pairedToken)) {
                                if (offerAmount !== 'N/A' && receiveAmount !== 'N/A') {
                                    let tokenPrice = receiveAmount / offerAmount;
                                    const pairedTokenPrice = await fetchPairedTokenPrice(tokens[contractAddress].pairedToken, isPoolMode);
                                    if (pairedTokenPrice) {
                                        tokenPrice *= pairedTokenPrice;
                                    }
                                    latestTokenPrice = tokenPrice < 1e-6 ? tokenPrice.toFixed(15) : tokenPrice.toFixed(6);
                                    mostRecentTransaction = false;
                                }
                            }

                            // Prepare data for caching and file writing
                            const transactionData = {
                                pages,  // Pass pages for cache size control
                                txHash,
                                timestamp,
                                actionType,
                                tokenPair,
                                buyerHoldings: isPoolMode ? 'N/A' : await fetchTraderHoldings(contractAddress, sender, tokens[contractAddress].decimals),
                                totalSupply: isPoolMode ? 'N/A' : await fetchTotalSupply(contractAddress, tokens[contractAddress].decimals),
                                offerAmount,
                                receiveAmount,
                                sender
                            };

                            // Add the transaction to the cache
                            addTransactionToCache(tokenName, txHash, transactionData);

                            // Write the new transaction to the file content
                            fileContent += `${timestamp}\n${actionType}\n${tokenName}\n${transactionData.tokenPair}\n${transactionData.buyerHoldings}\n${transactionData.totalSupply}\n${formatLargeNumber(offerAmount)}\n${formatLargeNumber(receiveAmount)}\n`;
                            fileContent += `${shortenAddress(sender)}\nhttps://chainsco.pe/terra2/address/${sender}\n`;
                            fileContent += `${shortenAddress(txHash)}\nhttps://chainsco.pe/terra2/tx/${txHash}\n\n`;

                            markTransactionProcessed(tokenName, txHash);
                        }
                    }
                }
            }
        }
    }

    // Include latest token price, if available
    latestTokenPrice = latestTokenPrice ? latestTokenPrice : lastValidPrice[tokenName] || 'N/A'; // Currency-specific price
    lastValidPrice[tokenName] = latestTokenPrice !== 'N/A' ? latestTokenPrice : lastValidPrice[tokenName] || 'N/A';

    if (newTransactionsFound && latestTokenPrice) {
        fileContent = `${tokenName}\n$${latestTokenPrice}\n\n` + fileContent;
    } else {
        // Ensure the fallback price has a dollar sign
        const fallbackPrice = lastValidPrice[tokenName].startsWith('$') ? lastValidPrice[tokenName] : `$${lastValidPrice[tokenName]}`;
        fileContent = `${tokenName}\n${fallbackPrice}\n\n` + fileContent;
    }

    // Write the final content to the file
    try {
        fs.writeFileSync(filePath, fileContent.trim(), 'utf8');
        logToFileAndConsole(`Successfully written data to ${filePath} for ${tokenName}`);
    } catch (error) {
        logToFileAndConsole(`Error writing to file ${filePath}: ${error.message}`);
    }
}

// Function to display the ASCII menu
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
        
        Note: Pool Mode improves speed by 10000%! 
        Choose this option for faster performance without querying total holdings and total supply.
        
        --------------------------------------
        3. Toggle Tokens (Enable/Disable tokens)
        --------------------------------------

        Please choose an option (1, 2, or 3):
    `);

    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        rl.question('Enter your choice: ', async (choice) => {
            choice = choice.trim(); // Trim extra spaces or newlines
            if (choice === '3') {
                await toggleCurrencies(tokens); // After toggling, go back to main menu
                const menuChoice = await displayMenu(tokens); // Back to main menu
                resolve(menuChoice); // User can now select 1 or 2 to start the program
            } else if (choice === '1' || choice === '2') {
                rl.close();
                resolve(choice); // Continue with user choice
            } else {
                console.log('Invalid choice. Please select 1, 2, or 3.');
                rl.close();
                resolve(await displayMenu(tokens)); // Re-display menu on invalid input
            }
        });
    });
}

// Toggle currencies and allow going back without starting the program
async function toggleCurrencies(tokens) {
    let activeIndex = 0;
    const tokenAddresses = Object.keys(tokens);

    function displayTokenMenu() {
        console.clear();
        console.log("Toggle currencies (X = enabled):\n");
        tokenAddresses.forEach((address, index) => {
            const token = tokens[address];
            const isSelected = index === activeIndex;
            const status = token.enabled ? '[X]' : '[ ]';
            console.log(`${isSelected ? '>' : ' '} ${status} ${token.name}`);
        });
        console.log("\nUse arrow keys to navigate and 'T' to toggle. Press 'B' to go back.");
    }

    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        function onKeyPress(key) {
            key = key.toString(); // Convert the buffer to string

            if (key === '\u001B\u005B\u0041') { // Up arrow
                activeIndex = (activeIndex > 0) ? activeIndex - 1 : tokenAddresses.length - 1;
                displayTokenMenu();
            } else if (key === '\u001B\u005B\u0042') { // Down arrow
                activeIndex = (activeIndex < tokenAddresses.length - 1) ? activeIndex + 1 : 0;
                displayTokenMenu();
            } else if (key.toLowerCase() === 't') { // Toggle
                const address = tokenAddresses[activeIndex];
                tokens[address].enabled = !tokens[address].enabled;
                displayTokenMenu();
            } else if (key.toLowerCase() === 'b') { // Go back to the previous menu
                rl.close();
                process.stdin.setRawMode(false); // Restore stdin mode after exiting
                process.stdin.pause();
                resolve(); // End the token toggling and return to main menu
            }
        }

        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onKeyPress);
        displayTokenMenu();
    });
}

// Existing code and functions...

// Ensure this is the only `main()` function in your script
async function main() {
    const tokens = readTokenFile();

    // Display the main menu to let the user choose the mode
    const choice = await displayMenu(tokens);

    const isPoolMode = (choice === '2');
    logToFileAndConsole(`Running in ${isPoolMode ? 'Pool Mode' : 'Standard Mode'}`);

    // Initialize variable for user-defined pages
    let userDefinedPages = 1;

    // Ask for pages even in pool mode (user-defined number of pages)
    userDefinedPages = await askForPages();

    while (true) { // Infinite loop to make the program run continuously
        // Fetch LUNA price initially
        await writeToFile('LUNA', [], null, tokens, isPoolMode);

        // Process all enabled tokens concurrently
        await Promise.all(
            Object.entries(tokens).map(async ([contractAddress, tokenInfo]) => {
                if (tokenInfo.enabled) {
                    // Get the total available pages dynamically before each fetch
                    const totalPages = await checkAvailablePages(contractAddress);

                    // Fetch only the most recent pages as defined by the user
                    const transactions = await fetchTransactions(contractAddress, Math.min(userDefinedPages, totalPages), tokenInfo.name);
                    await writeToFile(tokenInfo.name, transactions, contractAddress, tokens, isPoolMode);
                }
            })
        );

        // Fetch LUNA price again after processing all tokens
        await writeToFile('LUNA', [], null, tokens, isPoolMode);

        logToFileAndConsole(`Completed one cycle, starting again...`);
    }
}

// Start the program
main().catch((err) => {
    logToFileAndConsole(`Unhandled error in main: ${err}`);
});

