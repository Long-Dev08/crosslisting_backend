"use strict"
const fs = require('fs');
const Promise = require('bluebird');
const restAPIs = require('./index');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

let userId = data.userId,
    items = data.items,
    errorCount = 0,
    successCount = 0,
    isCancelled = false;

function sanitizeTitle(title) {
    if (!title) return title;
    return title.replace(/[\r\n\t]/g, ' ').trim();
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

process.on('SIGTERM', () => {
    isCancelled = true;
    process.exit(0);
});

process.on('SIGINT', () => {
    isCancelled = true;
    process.exit(0);
});


const processItems = async () => {
    let processedCount = 0;
    
    const processItem = async (item, index) => {
        if (isCancelled) {
            return;
        }
        
        try {
            const progressData = {
                imported: successCount, 
                failed: errorCount, 
                total: items.length, 
                status: `Processing items (${index + 1}/${items.length}).`,
                title: sanitizeTitle(item.title),
                imageUrl: item.imageUrl,
                action: 'process'
            };
            
            const jsonString = JSON.stringify(progressData) + '\n';
            process.stdout.write(jsonString);
            
            const result = await restAPIs.importUniversalItem_api(userId, item);
            
            if (result && result.success) {
                successCount++;
            } else {
                errorCount++;
            }
            
            processedCount++;
            await sleep(500);

        } catch (e) {
            errorCount++;
            processedCount++;
            const errorProgressData = {
                imported: successCount, 
                failed: errorCount, 
                total: items.length, 
                status: `An error occured while importing an item.`,
                action: 'error'
            };
            
            const jsonString = JSON.stringify(errorProgressData) + '\n';
            process.stdout.write(jsonString);
        }
    };
    
    await Promise.map(items, (item, index) => processItem(item, index), { concurrency: 3 });
    
    await sleep(3000);
    process.exit(0);
}

processItems();
