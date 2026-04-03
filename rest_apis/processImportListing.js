"use strict"
const fs = require('fs');
const restAPIs = require('./index');
const poshmarkAPIs = require('../poshmark_apis');
const mercariAPIs = require('../mercari_apis');
const depopAPIs = require('../depop_apis');
const grailedAPIs = require('../grailed_apis');
const ebayAPIs = require('../ebay_apis');
const vintedAPIs = require('../vinted_apis');
const etsyAPIs = require('../etsy_apis');
const whatnotAPIs = require('../whatnot_apis');
const { MARKETS } = require('../consts');
const BluebirdPromise = require('bluebird');
const utils = require('../utils');
const _ = require('lodash');
const { promisePool } = require('../db_connection');
const { v4: uuidv4 } = require('uuid');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

let userId = data.userId,
    items = data.items,
    importFrom = data.importFrom,
    marketUserId = data.marketUserId,
    mode = data.mode || "active",
    importAll = data.importAll || false,
    errorCount = 0,
    successCount = 0,
    skippedCount = 0,
    isCancelled = false;

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function reportProgress(action, status, additionalData = {}) {
    const progressData = {
        imported: successCount, 
        failed: errorCount, 
        skipped: skippedCount,
        status,
        action,
        ...additionalData
    };
    
    // ensure title has no newlines
    if (progressData.title) {
        progressData.title = progressData.title.replace(/[\r\n\t]/g, ' ').trim();
    }
    
    const jsonString = JSON.stringify(progressData) + '\n';
    process.stdout.write(jsonString);
}

process.on('SIGTERM', () => {
    isCancelled = true;
    process.exit(0);
});

process.on('SIGINT', () => {
    isCancelled = true;
    process.exit(0);
});

const findDuplicateItem = async ( userId, market, itemId) => {
    try {
        let sql = `SELECT inv.id, inv.title FROM ${market}_inventory ma LEFT JOIN inventory inv ON (ma.userId=inv.userId AND ma.inventoryId=inv.id) WHERE ma.userId=? AND ma.listedId=? AND (ma.importedAs<>"draft" OR ma.importedAs is NULL);`
        const [results] = await promisePool.query(sql, [userId, itemId]);
        if (results.err) throw results.err;
        if ( results.length === 0 ) return { id:null, title:null };
        if ( results.length > 0 ) {
        const { id, title } = results[0];
        return { id, title};
        }
        return { id:null, title:null };
    } catch (e) {
        return { id:null, title:null };
    }
    
}

const processItem = async (market, marketUserId, listedId) => {
    let itemInfo, itemData;
    switch (market) {
        case MARKETS.poshmark.toLowerCase():
            itemInfo = await poshmarkAPIs.getPoshmarkItemDetails(marketUserId, listedId);
            itemData = await utils.processItemFromPoshmark(itemInfo);
            break;
        case MARKETS.mercari.toLowerCase():
            const item = await mercariAPIs.getMercariItemDetails(marketUserId, listedId);
            const title = item.name;
            const description = item.description;
            const condition = item.itemCondition;
            const brand = item.brand?.brandName ?? null;
            const tags = _.join(item.tags?.tags, ',');
            const listingPrice = `${item.price / 100}`;
            const originPrice = `${item.originalPrice / 100}`;
            const assets = item.photos;
            const categories = item.itemCategoryHierarchy
            const size = item.itemSize;
            const currency = 'USD';
            const seller = item.seller.sellerName;
            itemInfo = {
                id: item.itemId,
                assets,
                itemDetails: { title, description, brand, condition, tags, categories, size },
                prices: { listingPrice, originPrice, currency },
                seller
            } 
            itemData = await utils.processItemFromMercari(itemInfo);
            break;
        case MARKETS.depop.toLowerCase():
            itemInfo = await depopAPIs.getDepopItemDetails(marketUserId, listedId);
            itemData = await utils.processItemFromDepop(itemInfo);
            break;
        case MARKETS.ebay.toLowerCase():
            itemInfo = await ebayAPIs.getEbayItemDetails(marketUserId, listedId);
            itemData = await utils.processItemFromEbay(itemInfo);
            break;
        case MARKETS.grailed.toLowerCase():
            itemInfo = await grailedAPIs.getGrailedItemDetails(marketUserId, listedId);
            itemData = await utils.processItemFromGrailed(itemInfo);
            break;
        // case MARKETS_NOT_SUPPORT.vinted.toLowerCase():
        //     itemInfo = await vintedAPIs.getVintedItemDetails(marketUserId, listedId);
        //     itemData = await utils.processItemFromVinted(itemInfo);
        //     break;
        case MARKETS.etsy.toLowerCase():
            itemInfo = await etsyAPIs.getEtsyItemDetails(marketUserId, listedId);
            itemData = await utils.processItemFromEtsy(itemInfo);
            break;
        case MARKETS.whatnot.toLowerCase():
            itemInfo = await whatnotAPIs.getWhatnotItemDetails(marketUserId, listedId, uuidv4(), uuidv4())
            if (!itemInfo.category?.id) {
                return reject({ importMarket, message: "Invalid category." });
            }
            const sessionId = uuidv4();
            const viewId = uuidv4();
            const [shippingProfiles, categoryDetails] = await Promise.all([
                whatnotAPIs.getWhatnotShippingProfile(marketUserId, sessionId, viewId, itemInfo.category.id),
                whatnotAPIs.getWhatnotCategoryDetails(itemInfo.category.id)
            ])
            
            itemData = await utils.processItemFromWhatnot(itemInfo, shippingProfiles, categoryDetails);
            break;  
    }
    return { itemInfo, itemData, slug: itemInfo?.slug ?? null }
}

const processItems = async () => {
    try {
        const market = importFrom.toLowerCase().split("_")[0];

        await BluebirdPromise.map(items, async (item, index) => {
            if (isCancelled) {
                return null;
            }
            let imageUrl = null, title = null;
            try {
                let result = null, currentProgress = null;
                const dupTitle = await findDuplicateItem(userId, market, item.id);
                title = dupTitle.title;
                if (dupTitle.id) {
                    skippedCount++;
                    currentProgress = "skipped";
                    //add delay to provide proper progress report
                    await sleep(200);
                } else {
                    const { itemData, slug } = await processItem(market, marketUserId, item.id);
                    imageUrl = itemData.inventory_data.assets && itemData.inventory_data.assets.length > 0 
                        ? itemData.inventory_data.assets[0].uri_large 
                        : null;
                    title = itemData?.inventory_data?.primaryDetails?.title;
                    const inventoryData = { 
                        mode, 
                        userId, 
                        importFrom: importFrom,
                        slug: slug,
                        data: itemData.market_data, 
                        ...itemData.inventory_data
                    };

                    result = await restAPIs.saveImportedListing(inventoryData);
                    
                    if (result && result.id) {
                        successCount++;
                        currentProgress = "success";
                    } else {
                        errorCount++;
                        currentProgress = "error";
                    }
                }
                reportProgress('process', `Processing item ${index + 1}/${items.length}: ${title || 'Unknown'}`, {
                    itemId: item.id,
                    title: title,
                    imageUrl: imageUrl,
                    total: items.length,
                    currentProgress
                });
                
                return result;
            } catch (e) {
                errorCount++;
                reportProgress('process', `Error processing item ${index + 1}/${items.length}: ${title || 'Unknown'}`, {
                    itemId: item.id,
                    title: title,
                    imageUrl: imageUrl,
                    total: items.length,
                    currentProgress: "error",
                    error: e.message
                });
                return null;
            }
        }, { concurrency: 3 });
        
        // Generate completion message
        const totalItems = items.length;
        const importedCount = totalItems - skippedCount - errorCount;
        const messageParts = [];
        
        if (importedCount > 0) {
            messageParts.push(`Successfully imported ${importedCount} item${importedCount === 1 ? '' : 's'}`);
        }
        
        if (skippedCount > 0) {
            messageParts.push(`${skippedCount} item${skippedCount === 1 ? '' : 's'} already existed`);
        }
        
        if (errorCount > 0) {
            messageParts.push(`${errorCount} item${errorCount === 1 ? '' : 's'} failed to import`);
        }
        
        const message = messageParts.length > 0 
            ? messageParts.join('. ') + '.'
            : 'No items were processed';
        
        reportProgress('complete', message, {
            total: items.length
        });
        
        await sleep(1000);
        process.exit(0);
        
    } catch (error) {
        console.error('Error in processItems:', error);
        reportProgress('error', `Item processing failed: ${error.message}`, {
            total: items.length,
            error: error.message,
            stack: error.stack
        });
        await sleep(1000);
        process.exit(1);
    }
}

const processImportAll = async () => {
    try {
        const [market, area] = importFrom.toLowerCase().split("_");
        const apiFunction = restAPIs.getApiFunction(market);
        if (!apiFunction) {
            throw new Error(`No API function found for market: ${market}`);
        }
        
        const results = await restAPIs.scanCloset(apiFunction, marketUserId, market, area);
    
        if (results && results.closet && results.closet.length > 0) {
            await BluebirdPromise.map(results.closet, async (item) => {
                try {
                    let result = null, currentProgress = null, imageUrl = null;
                    const dupTitle = await findDuplicateItem(userId, market, item.listedId);
                    if (dupTitle.id) {
                        skippedCount++;
                        currentProgress = "skipped";
                    } else {
                        const { itemData, slug } = await processItem(market, marketUserId, item.listedId);
                        imageUrl = itemData.inventory_data.assets && itemData.inventory_data.assets.length > 0 
                            ? itemData.inventory_data.assets[0].uri_large 
                            : null;
                        const inventoryData = { 
                            mode, 
                            userId, 
                            importFrom: importFrom,
                            slug: slug,
                            data: itemData.market_data, 
                            ...itemData.inventory_data
                        };
    
                        result = await restAPIs.saveImportedListing(inventoryData);
                        if (result && result.id) {
                            successCount++;
                            currentProgress = "success";
                        } else {
                            errorCount++;
                            currentProgress = "error";
                        }
                    }
                    reportProgress('process', `Processing item: ${item.title || 'Unknown'}`, {
                        itemId: item.listedId,
                        title: item.title,
                        imageUrl: imageUrl,
                        total: results.closet.length,
                        currentProgress
                    });
                    return result;
                } catch (e) {
                    errorCount++;
                    reportProgress('process', `Error processing item: ${item.title || 'Unknown'}`, {
                        itemId: item.listedId,
                        title: item.title,
                        total: results.closet.length,
                        currentProgress: "error",
                        error: e.message
                    });
                    return null;
                }
            }, { concurrency: 3 });
            
            // Generate completion message
            const totalItems = results.closet.length;
            const importedCount = totalItems - skippedCount - errorCount;
            const messageParts = [];
            
            if (importedCount > 0) {
                messageParts.push(`Successfully imported ${importedCount} item${importedCount === 1 ? '' : 's'}`);
            }
            
            if (skippedCount > 0) {
                messageParts.push(`${skippedCount} item${skippedCount === 1 ? '' : 's'} already existed`);
            }
            
            if (errorCount > 0) {
                messageParts.push(`${errorCount} item${errorCount === 1 ? '' : 's'} failed to import`);
            }
            
            const message = messageParts.length > 0 
                ? messageParts.join('. ') + '.'
                : 'No items were processed';
            
            reportProgress('complete', message, {
                total: results.closet.length
            });
            await sleep(1000);
            process.exit(0);
        } else {
            reportProgress('complete', `No items found to import from ${market} marketplace.`);
            await sleep(1000);
            process.exit(0);
        }
        
    } catch (error) {
        reportProgress('error', `Import process failed: ${error.message}`);
        await sleep(3000);
        process.exit(1);
    }
}


if (importAll) {
    processImportAll().catch(error => {
        console.error('Unhandled error in processImportAll:', error);
        process.exit(1);
    });
} else {
    processItems().catch(error => {
        console.error('Unhandled error in processItems:', error);
        process.exit(1);
    });
}


