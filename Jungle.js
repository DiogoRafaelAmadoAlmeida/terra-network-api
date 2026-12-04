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
const debugLogFilePath = path.join(__dirname, 'BlockchainTestDebug.txt');

// Clear the debug log file on each run
fs.writeFileSync(debugLogFilePath, '', 'utf8');

// Maximum number of lines allowed in the debug log file during a single run
const MAX_LOG_LINES = 1000;

// File paths
const validatedAddressesFilePath = path.join(__dirname, 'ValidatedAddresses.txt');
const adminAddressesFilePath = path.join(__dirname, 'AdminAddresses.txt');
const tokensFilePath = path.join(__dirname, 'CAtokens.txt');
const webpageContentDir = path.join(__dirname, '..', 'webpage_content');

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
        logData = logData.slice(logData.length - MAX_LOG_LINES);
    }

    // Write the updated log data back to the file
    fs.writeFileSync(debugLogFilePath, logData.join('\n'), 'utf8');
}

// Process the shutdown gracefully
process.on('SIGINT', () => {
    logToFileAndConsole('Gracefully shutting down...');
    process.exit(); // Exit the program
});

// Function to read token file
function readTokenFile() {
    logToFileAndConsole('Reading tokens from CAtokens.txt file');
    const data = fs.readFileSync(tokensFilePath, 'utf8');

    const tokens = {};
    data.split('\n').forEach((line, index) => {
        const trimmedLine = line.replace(/\s+/g, ' ').trim();
        if (!trimmedLine) {
            logToFileAndConsole(`Skipping empty line at index ${index}`);
            return;
        }

        const [tokenName, address, decimals, pairedToken] = trimmedLine.split(' ');
        if (tokenName && address && decimals && pairedToken) {
            tokens[address] = { name: tokenName, decimals: parseInt(decimals), pairedToken, enabled: true };
            logToFileAndConsole(`Loaded token ${tokenName} with address ${address}, decimals ${decimals}, and paired token ${pairedToken}`);
        }
    });
    return tokens;
}

function readAdminAddressesFile() {
    logToFileAndConsole('Reading admin addresses from AdminAddresses.txt file');
    const data = fs.readFileSync(adminAddressesFilePath, 'utf8');

    const admins = {};
    data.split('\n').forEach((line, index) => {
        const [username, address] = line.split(' ');
        if (username && address) {
            admins[address] = { username, enabled: true };
            logToFileAndConsole(`Loaded admin: ${username} with address: ${address}`);
        }
    });

    return admins; // <-- Add this line to return the result
}

// Function to get the token price from the content file
function getTokenPrice(tokenName) {
    const filePath = path.join(webpageContentDir, `webpage_content_${tokenName.toLowerCase()}.txt`);
    logToFileAndConsole(`Looking for token price in: ${filePath}`);

    try {
        if (fs.existsSync(filePath)) {
            const lines = fs.readFileSync(filePath, 'utf8').split('\n');
            logToFileAndConsole(`Found token price file, content: ${lines.join(' ')}`);

            if (lines.length > 1) {
                const priceMatch = lines[1].match(/\$([\d\.]+)/);
                if (priceMatch && priceMatch[1]) {
                    return parseFloat(priceMatch[1]);
                }
            } else {
                logToFileAndConsole(`No sufficient content in the price file for ${tokenName}.`);
            }
        } else {
            logToFileAndConsole(`Price file does not exist for ${tokenName}`);
        }
    } catch (error) {
        logToFileAndConsole(`Error reading token price for ${tokenName}: ${error.message}`);
    }
    return null;
}

// Function to convert micro amounts to human-readable based on decimals
function convertMicroAmount(amount, decimals) {
    return parseFloat(amount) / Math.pow(10, decimals);
}

// Function to display the ASCII menu
async function displayMenu(tokens, admins) {
    console.clear();
    console.log(`
        =======================================
                DioAlma Protocol Jungle
        =======================================
        www.dioalmaprotocol.pt
        Telegram: t.me/dioalmaprotocol

        1. Start scanning transactions
        2. Toggle Tokens (Enable/Disable tokens)
        3. Display Admin Addresses and Toggle

        --------------------------------------

        Please choose an option (1, 2, or 3):
    `);

    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        rl.question('Enter your choice: ', async (choice) => {
            choice = choice.trim();
            if (choice === '2') {
                await toggleCurrencies(tokens);
                const menuChoice = await displayMenu(tokens, admins);
                resolve(menuChoice);
            } else if (choice === '3') {
                await toggleAdminAddresses(admins);
                const menuChoice = await displayMenu(tokens, admins);
                resolve(menuChoice);
            } else if (choice === '1') {
                rl.close();
                resolve(choice);
            } else {
                console.log('Invalid choice. Please select 1, 2, or 3.');
                rl.close();
                resolve(await displayMenu(tokens, admins)); // Re-display menu on invalid input
            }
        });
    });
}

// Function to toggle admin addresses
async function toggleAdminAddresses(admins) {
    let activeIndex = 0;
    const adminAddresses = Object.keys(admins);

    function displayAdminMenu() {
        console.clear();
        console.log("Toggle admin addresses (X = enabled):\n");
        adminAddresses.forEach((address, index) => {
            const admin = admins[address];
            const isSelected = index === activeIndex;
            const status = admin.enabled ? '[X]' : '[ ]';
            console.log(`${isSelected ? '>' : ' '} ${status} ${admin.username} - ${address}`);
        });
        console.log("\nUse arrow keys to navigate and 'T' to toggle. Press 'B' to go back.");
    }

    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        function onKeyPress(key) {
            key = key.toString();
            if (key === '\u001B\u005B\u0041') { // Up arrow
                activeIndex = (activeIndex > 0) ? activeIndex - 1 : adminAddresses.length - 1;
                displayAdminMenu();
            } else if (key === '\u001B\u005B\u0042') { // Down arrow
                activeIndex = (activeIndex < adminAddresses.length - 1) ? activeIndex + 1 : 0;
                displayAdminMenu();
            } else if (key.toLowerCase() === 't') { // Toggle
                const address = adminAddresses[activeIndex];
                admins[address].enabled = !admins[address].enabled;
                displayAdminMenu();
            } else if (key.toLowerCase() === 'b') {
                rl.close();
                process.stdin.setRawMode(false);
                process.stdin.pause();
                resolve();
            }
        }

        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onKeyPress);
        displayAdminMenu();
    });
}

// Function to toggle tokens
async function toggleCurrencies(tokens) {
    let activeIndex = 0;
    const tokenAddresses = Object.keys(tokens);

    function displayTokenMenu() {
        console.clear();
        console.log("Toggle tokens (X = enabled):\n");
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
            output: process.stdout,
        });

        function onKeyPress(key) {
            key = key.toString();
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
            } else if (key.toLowerCase() === 'b') {
                rl.close();
                process.stdin.setRawMode(false);
                process.stdin.pause();
                resolve();
            }
        }

        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onKeyPress);
        displayTokenMenu();
    });
}

// Function to ask for the number of pages to scan
async function askForPages() {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        rl.question('Enter the number of pages to scan (0 for all available): ', (pages) => {
            rl.close();
            const pageCount = parseInt(pages);
            if (!isNaN(pageCount) && pageCount >= 0) {
                resolve(pageCount); // Allow 0 to represent "all available"
            } else {
                console.log('Invalid input. Please enter a valid number.');
                resolve(askForPages());  // Recursively prompt for valid input
            }
        });
    });
}

// Append validated address, memo, and USD value to the ValidatedAddresses.txt file
function appendValidatedAddress(address, memo, totalValueUSD) {
    const data = `${address} - ${memo} - $${totalValueUSD.toFixed(6)}\n`;

    try {
        logToFileAndConsole(`Attempting to append data to ValidatedAddresses.txt: ${data}`);

        // Append the validated address, memo, and USD value to the file
        fs.appendFileSync(validatedAddressesFilePath, data, 'utf8');
        logToFileAndConsole(`Successfully appended validated address: ${address}, Memo: ${memo}, Value: $${totalValueUSD.toFixed(6)}`);
    } catch (error) {
        logToFileAndConsole(`Error writing to ValidatedAddresses.txt: ${error.message}`);
    }
}

async function scanTransactions(address, tokens) {
    logToFileAndConsole(`Scanning transactions for address: ${address}`);

    const params = {
        'events': `transfer.recipient='${address}'`,
        'order_by': 'ORDER_BY_DESC',
    };

    try {
        const response = await axios.get('https://phoenix-lcd.terra.dev/cosmos/tx/v1beta1/txs', { params });
        if (response && response.data && response.data.tx_responses && response.data.tx_responses.length > 0) {
            for (const tx of response.data.tx_responses) {
                const txHash = tx.txhash;

                // Skip this transaction if it has already been processed
                if (processedTxHashes[txHash]) {
                    logToFileAndConsole(`Transaction ${txHash} already processed, skipping.`);
                    continue;
                }

                const txDate = tx.timestamp;
                const rawTx = tx.tx.body;
                let memo = rawTx.memo || ''; // Extract memo directly from the transaction body if available

                // Log the memo before checking for 'swap'
                logToFileAndConsole(`Transaction ${txHash} has memo: "${memo}"`);

                // Log and skip if memo contains 'swap'
                if (memo.toLowerCase().includes('swap')) {
                    logToFileAndConsole(`Transaction ${txHash} (Date: ${txDate}) is a swap, skipping.`);
                    continue;
                }

                // If the memo exists and doesn't contain "swap," log it and process it
                if (memo) {
                    logToFileAndConsole(`Processing transaction ${txHash} with memo: ${memo}`);

                    const events = tx.logs[0].events;
                    for (const event of events) {
                        if (event.type === 'wasm') {
                            const offerAssetAddress = event.attributes.find(a => a.key === 'offer_asset')?.value;
                            const receiveAssetAddress = event.attributes.find(a => a.key === 'ask_asset')?.value;

                            // Find the token in question
                            const receiveAssetName = receiveAssetAddress ? tokens[receiveAssetAddress]?.name || 'Unknown' : 'Unknown';

                            logToFileAndConsole(`Attempting to retrieve price for token: ${receiveAssetName}`);

                            if (receiveAssetName !== 'Unknown') {
                                // Fetch the token price from the content file
                                const tokenPrice = getTokenPrice(receiveAssetName);
                                logToFileAndConsole(`Token price for ${receiveAssetName}: ${tokenPrice}`);

                                if (tokenPrice !== null && !isNaN(tokenPrice)) {
                                    // Convert the received amount to human-readable format
                                    const receiveAmountAttr = event.attributes.find(a => a.key === 'return_amount')?.value || '0';
                                    const receiveAmount = convertMicroAmount(receiveAmountAttr, tokens[receiveAssetAddress]?.decimals || 6);

                                    logToFileAndConsole(`Receive amount for ${receiveAssetName}: ${receiveAmount}`);

                                    if (receiveAmount !== undefined && !isNaN(receiveAmount)) {
                                        const totalValueUSD = receiveAmount * tokenPrice;

                                        // Log and append validated transaction details
                                        logToFileAndConsole(`Appending validated transaction: ${txHash} - Memo: ${memo}, USD Value: $${totalValueUSD.toFixed(6)}`);

                                        // Append the validated transaction
                                        appendValidatedAddress(address, memo, totalValueUSD);
                                    } else {
                                        logToFileAndConsole(`Error: Invalid receive amount for ${receiveAssetName} in transaction ${txHash}.`);
                                    }
                                } else {
                                    logToFileAndConsole(`Error: Token price is not available for ${receiveAssetName} in transaction ${txHash}.`);
                                }
                            } else {
                                logToFileAndConsole(`Receive asset name not found for transaction ${txHash}, skipping.`);
                            }
                        }
                    }
                } else {
                    logToFileAndConsole(`Transaction ${txHash} (Date: ${txDate}) ignored: No memo found.`);
                }

                // Mark the transaction as processed to avoid future repeats
                processedTxHashes[txHash] = true;
            }
        } else {
            logToFileAndConsole(`No transactions found for address: ${address}`);
        }
    } catch (error) {
        logToFileAndConsole(`Error scanning transactions for address ${address}: ${error.message}`);
    }
}

// Append validated address, memo, and USD value to the ValidatedAddresses.txt file
function appendValidatedAddress(address, memo, totalValueUSD) {
    const data = `${address} - ${memo} - $${totalValueUSD.toFixed(6)}\n`;

    try {
        logToFileAndConsole(`Attempting to append data to ValidatedAddresses.txt: ${data}`);

        // Append the validated address, memo, and USD value to the file
        fs.appendFileSync(validatedAddressesFilePath, data, 'utf8');
        logToFileAndConsole(`Successfully appended validated address: ${address}, Memo: ${memo}, Value: $${totalValueUSD.toFixed(6)}`);
    } catch (error) {
        logToFileAndConsole(`Error writing to ValidatedAddresses.txt: ${error.message}`);
    }
}

// Main function to run the program in cycles
async function main() {
    const tokens = readTokenFile();
    const adminAddresses = readAdminAddressesFile();

    // Display the menu once at the beginning
    logToFileAndConsole('Displaying menu for the first time...');
    const choice = await displayMenu(tokens, adminAddresses);

    if (choice === '1') {
        const pages = await askForPages(); 

        while (true) { // Keep the scan running indefinitely in a loop
            logToFileAndConsole('Starting a new scan cycle...');

            // Scan transactions for each enabled admin address
            for (const [address, adminInfo] of Object.entries(adminAddresses)) {
                if (adminInfo.enabled) {
                    await scanTransactions(address, tokens); // Scan transactions
                }
            }

            logToFileAndConsole('Cycle complete, waiting 10 seconds for the next scan...');
            await new Promise(resolve => setTimeout(resolve, 10000)); // Wait 10 seconds before next scan
        }
    } else {
        logToFileAndConsole('Exiting or handling other menu options...');
    }
}

main().catch((err) => {
    logToFileAndConsole(`Unhandled error in main: ${err.message}`);
});

