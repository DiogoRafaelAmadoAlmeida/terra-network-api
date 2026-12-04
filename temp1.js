const fs = require('fs');
const path = require('path');
const axios = require('axios');
const readline = require('readline');

// Base URL for the Terra LCD API
const BASE_URL = 'https://phoenix-lcd.terra.dev';

// Debug log file path for logs
const debugLogFilePath = path.join(__dirname, 'BlockchainTestDebug.txt');

// Clear the debug log file on each run
fs.writeFileSync(debugLogFilePath, '', 'utf8');

// Create a write stream for the debug log file
const debugLogFile = fs.createWriteStream(debugLogFilePath, { flags: 'a' });

// Function to log to both console and debug file
function logToFileAndConsole(message) {
    const logMessage = `[${new Date().toISOString()}] ${message}`;
    console.log(logMessage);
    debugLogFile.write(`${logMessage}\n`);
}

// Retry function for API calls with exponential backoff
async function retryApiCall(apiCallFunction, retryCount = 2) {
    let delay = 2000; // Start with a 2-second delay

    for (let i = 0; i < retryCount; i++) {
        try {
            return await apiCallFunction();
        } catch (error) {
            logToFileAndConsole(`Attempt ${i + 1} failed with error: ${error.message}`);
            if (i < retryCount - 1) {
                logToFileAndConsole(`Retrying after ${delay / 1000} seconds...`);
                await new Promise(resolve => setTimeout(resolve, delay)); // Wait before retrying
                delay *= 2; // Exponential backoff: double the delay for each retry
            } else {
                logToFileAndConsole(`All retries failed.`);
                return null; // Final failure, returning null
            }
        }
    }
}

// Function to fetch transactions using HTTP GET requests
async function fetchTransactions(contractAddress, pages) {
    logToFileAndConsole(`Fetching up to the last ${pages} pages for contract ${contractAddress}`);

    let allTransactions = [];
    let nextKey = null;

    for (let page = 1; page <= pages; page++) {
        logToFileAndConsole(`Fetching page ${page}...`);

        const params = {
            'events': `wasm._contract_address='${contractAddress}'`,
            'pagination.limit': '100',
            'order_by': 'ORDER_BY_DESC',
        };

        if (nextKey) {
            params['pagination.key'] = nextKey;
        }

        const response = await retryApiCall(() => axios.get(`${BASE_URL}/cosmos/tx/v1beta1/txs`, { params }));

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

// Function to display the transaction order from the fetched transactions
function displayTransactionOrder(transactions) {
    logToFileAndConsole(`Displaying ${transactions.length} transactions in order of fetch:`);
    transactions.forEach((tx, index) => {
        logToFileAndConsole(`Transaction ${index + 1}: TxHash = ${tx.txhash}, Timestamp = ${tx.timestamp}`);
    });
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

// Main function to run the program
async function main() {
    // Ask how many pages the user wants to search
    const pages = await askForPages();

    // Fetch the last N pages of transactions for a test contract address (replace with your own contract address)
    const contractAddress = 'terra1spkm49wd9dqkranhrks4cupecl3rtgeqqljq3qrvrrts2ev2gw6sy5vz3k';  // Replace with a valid Terra contract address
    const transactions = await fetchTransactions(contractAddress, pages);

    // Display the order of transactions to check whether the youngest are fetched last
    displayTransactionOrder(transactions);
}

// Start the program
main().catch((err) => {
    logToFileAndConsole(`Unhandled error in main: ${err}`);
});

