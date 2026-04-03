"use strict"
const vendooAPIs = require('../vendoo_apis');
const data = JSON.parse(process.argv[2]);

let userId = data.userId,
    accounts = data.accounts,
    userRoleApiKey = data.userRoleApiKey,
    marketsToImport = data.marketsToImport,
    errorCount = 0,
    successCount = 0;
function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}


const processItems = async () => {
    //collect items from vendoo and save to database
    console.log(JSON.stringify({imported: successCount, failed: errorCount, total: 0, status: `Collecting items from vendoo.`}));
    let offset = 0; 
    let limit = 30;
    let loop = true;
    while(loop) {
        const { hits } = await vendooAPIs.getVendooItems(userRoleApiKey, offset, limit);
        const vendooItems = hits;
        let total = vendooItems?.total?.value;
        await Promise.all(vendooItems?.hits?.map(async data => {
            const { item_id, listings, item } = data._source;    
            vendooAPIs.saveVendooImportStatus(userId, item_id, JSON.stringify([]), JSON.stringify([]), 'not imported', JSON.stringify(listings), JSON.stringify(item));
        }));
        offset+=limit;
        let fetchedItems  = offset > total ? total : offset;
        console.log(JSON.stringify({imported: fetchedItems, failed: errorCount, total: total, status: `Collecting items from Vendoo (${fetchedItems}/${total}).`, action: 'collect'}));
        if (offset >= total){
            loop = false;
        }
    }

    //get save items from database and start importing from each listed markets (supported by CL) 
    const items = await vendooAPIs.getAllVendooItems(userId);

    for(let item of items){
        const listings = JSON.parse(item.listings);
        const _item = JSON.parse(item.itemData);
        const itemData = { item_id: item.listedId, listings, item: _item };
        const importResult = await vendooAPIs.processVendooItems(userId, itemData, accounts, marketsToImport);
        //trigger stdout to report progress to FE        
        if (importResult.inventoryId) {
            successCount++;
        }else{
            errorCount++;
        }
        //add delay in case marketplace has rate limit (adjust when necessary)
        sleep(500)
        console.log(JSON.stringify({imported: successCount, failed: errorCount, total: items.length, status: `Importing items from supported marketplaces (${successCount + errorCount}/${items.length}).`, action: 'process'}));
    }
    console.log(JSON.stringify({imported: successCount, failed: errorCount, total: items.length, status: `Importing items completed.`, action: 'process'}));
    sleep(3000)
    process.exit(0); // Exit when done
}


processItems()
