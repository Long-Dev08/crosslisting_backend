// matcherWorker.js
const _ = require('lodash');
const { parentPort, workerData } = require('worker_threads');
const { distance, closest } = require('fastest-levenshtein');

(async () => {
  try{
    const { inventoryItems, allClosets, titleSimilarityLimit, descriptionSimilarityLimit, userId } = workerData;
    const results = matchItems(allClosets, inventoryItems, titleSimilarityLimit, descriptionSimilarityLimit, userId);
    parentPort.postMessage(results);
  }catch(e){
    console.log(e);
    parentPort.postMessage({ error: e.message });
  }
})();

function matchItems(allClosets, inventoryItems, titleSimilarityLimit, descriptionSimilarityLimit, userId) {
  console.time("titleMatchTime:" + userId);
  const invCount = inventoryItems.length;
  const matchingResult = allClosets.reduce((acc, item) => {
    const matchIndex = findTitleMatch(acc, item, titleSimilarityLimit);
    if (matchIndex !== -1) {
      const match = acc[matchIndex];
      match.description = match.description || item.description;
      match.listedMarkets.push(item.listedMarket);
      match.listedIds.push(item.listedId);
      match.imageUrls.push(item.imageUrl);
      match.existings.push(0);
    } else {
      acc.push(createNewMatchItem(item));
    }
    return acc;
  }, inventoryItems);
  console.timeEnd("titleMatchTime:" + userId);
  const inventoryItems2 = matchingResult.splice(0, invCount);
  console.time("DescriptionMatchTime:" + userId);
  result = matchByDescription(inventoryItems2, matchingResult, descriptionSimilarityLimit);
  console.timeEnd("DescriptionMatchTime:" + userId);
  return result;
}

function findTitleMatch(acc, item, limit) {
    if (!item.title || item.listedMarket.includes("Depop")) return -1;
  
    const tempTitles = _.compact(acc.filter(accItem => !accItem.listedMarkets.includes(item.listedMarket)).map(m => m.title?.toLowerCase()));
  
    if (tempTitles.length > 0) {
      const closetTitle = closest(item.title.toLowerCase(), tempTitles);
      const nDiff = distance(closetTitle, item.title.toLowerCase());
      const similarity = 100 - (nDiff * 100.0 / Math.max(closetTitle.length, item.title.length));
      if (similarity >= limit) {
        return acc.findIndex(accItem => accItem.title && accItem.title.toLowerCase() === closetTitle && !accItem.listedMarkets.includes(item.listedMarket));
      }
    }
    return -1;
  }
  
  function createNewMatchItem(item) {
    return {
      inventoryIds: [],
      title: item.title,
      description: item.description,
      listedMarkets: [item.listedMarket],
      listedIds: [item.listedId],
      imageUrls: [item.imageUrl],
      existings: [0]
    };
  }
  
  function matchByDescription(inventoryItems2, matchingResult, limit) {
    return matchingResult.reduce((acc, item) => {
      const matchIndex = findDescriptionMatch(acc, item, limit);
      if (matchIndex !== -1) {
        const match = acc[matchIndex];
        match.description = match.description || item.description;
        match.listedMarkets.push(...item.listedMarkets);
        match.listedIds.push(...item.listedIds);
        match.imageUrls.push(...item.imageUrls);
        match.existings.push(...item.existings);
      } else {
        acc.push({ 
          inventoryIds: [...item.inventoryIds],
          title: item.title,
          description: item.description,
          listedMarkets: [...item.listedMarkets],
          listedIds: [...item.listedIds],
          imageUrls: [...item.imageUrls],
          existings: [...item.existings]
        });
      }
      return acc;
    }, inventoryItems2);
  }
  
  function findDescriptionMatch(acc, item, limit) {
    const itemMarketsSet = new Set(item.listedMarkets);
    if (!item.description) return -1;
  
    const tempDescriptions = acc
      .filter(accItem => accItem.description && !accItem.listedMarkets.some(value => itemMarketsSet.has(value)))
      .map(m => m.description.substring(0, 150)); // compare first 150 letters for performance
  
    if (tempDescriptions.length > 0) {
      const closetDescription = closest(item.description.substring(0, 150), tempDescriptions);
      const nDiff = distance(closetDescription, item.description.substring(0, 150));
      const similarity = 100 - (nDiff * 100.0 / Math.max(closetDescription.length, item.description.substring(0, 150).length));
      if (similarity >= limit) {
        return acc.findIndex(accItem => accItem.description?.substring(0, 150) === closetDescription && !accItem.listedMarkets.some(value => itemMarketsSet.has(value))) ;
      }
    }
    return -1;
  }