"use strict"
const { GoogleGenAI, createUserContent, createPartFromUri } = require('@google/genai');
const _ = require('lodash');
const fs = require('fs-extra');
const { MARKETS, GRAILED_COUNTRIES, VIDEO_EXTENSIONS, IMAGE_EXTENSIONS } = require('../consts');
const { Strings } = require("../strings");
const { promisePool } = require("../db_connection");
const utils = require('../utils');
const axios = require('axios');
const ebayAPIs = require('../ebay_apis');
const whatnotAPIs = require('../whatnot_apis');
const numjs = require('numjs');
const { v4: uuidv4 } = require('uuid');
const Bluebird = require("bluebird");
const multiparty = require('multiparty');
const sharp = require('sharp');

const poshmarkUSCatalog = fs.readJSONSync(`poshmark_apis/poshmark-catalog-us.json`);
const poshmarkCACatalog = fs.readJSONSync(`poshmark_apis/poshmark-catalog-ca.json`)
const mercariCategories = fs.readJSONSync('mercari_apis/mercari-categories.json');
const mercariSizes = fs.readJSONSync('mercari_apis/mercari-sizes.json');
const depopCategories = fs.readJSONSync('depop_apis/depop-categories.json');
const depopAttributes = fs.readJSONSync('depop_apis/depop-product-attributes.json')
const kidizenCategories = fs.readJSONSync('kidizen_apis/kidizen-categories.json');
const grailedCategories = fs.readJSONSync('grailed_apis/grailed-categories.json');
const grailedExactSizes = fs.readJSONSync('grailed_apis/grailed-exact-sizes.json');
const vintedGBCategories = fs.readJSONSync(`vinted_apis/vinted-categories-gb.json`);
const vintedUSCategories = fs.readJSONSync(`vinted_apis/vinted-categories-us.json`);
const vintedGBSizes = fs.readJSONSync('vinted_apis/vinted-sizes-gb.json');
const vintedUSSizes = fs.readJSONSync('vinted_apis/vinted-sizes-us.json');
const vintedUSBrands = fs.readJSONSync('vinted_apis/vinted-brands-us.json');
const vintedGBBrands = fs.readJSONSync('vinted_apis/vinted-brands-gb.json');
const vintedUSColors = fs.readJSONSync('vinted_apis/vinted-colors-us.json');
const vintedGBColors = fs.readJSONSync('vinted_apis/vinted-colors-gb.json');
const etsyCategories = fs.readJSONSync('etsy_apis/etsy_categories.json');

const keys = [process.env.GEMINI_API_KEY1, process.env.GEMINI_API_KEY3];

let keyIndex = 0;

const genAI1 = new GoogleGenAI({ apiKey: keys[0] });
// const genAI2 = new GoogleGenAI({ apiKey: keys[1] });
const genAI3 = new GoogleGenAI({ apiKey: keys[1] });

const config = {
    responseMimeType: 'application/json',
    safetySettings: [
        {
            category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            threshold: "BLOCK_NONE"
        },
        {
            category: "HARM_CATEGORY_HATE_SPEECH",
            threshold: "BLOCK_NONE"
        },
        {
            category: "HARM_CATEGORY_DANGEROUS_CONTENT",
            threshold: "BLOCK_NONE"
        },
        {
            category: "HARM_CATEGORY_HARASSMENT",
            threshold: "BLOCK_NONE"
        }
    ],
    temperature: 0,
    thinkingConfig: {
        thinkingBudget: 0, // Disables thinking
    },
}

const GEN_AI_MODEL = 'gemini-2.5-flash';
// const GEN_AI_MODEL = 'gemini-2.5-flash-lite';
const GEN_AI_MODEL_LITE = 'gemini-2.5-flash-lite';

exports.getGenAIClient = (keyIndex) => {
    // const genAIs = [genAI1, genAI2, genAI3];
    const genAIs = [genAI1, genAI3];
    return genAIs[keyIndex % keys.length];
}

exports.generatePrimaryDetailsFromGemini = async (aiClient, imageDatas, condition, descPrompt) => {
    let descText, otherText;
    try {
        if (!descPrompt || descPrompt.length < 10) {
            descPrompt = `
            You are a professional product description writer. Based on the provided product images, write a comprehensive and objective description of the item.

            ### Requirements:
            - The description should be **around 70 words** (not strict, just approximately).
            - Focus on **visible details**: appearance, materials, dimensions, structure, features, and functionality.
            - Mention any **visible imperfections or signs of wear**.
            - Include **brand, model, or sizing info** if clearly shown in the images.
            - Use a **neutral and factual tone** — avoid subjective, emotional, or promotional language.

            ### Output:
            - Return **only the product description paragraph** — no titles, no introductions, no labels.
            - Do **not** include any preamble like "Here is the description" or any headings.
            - Output must be **just one plain paragraph** of text.
            - Do **not** wrap the response in JSON or escape characters.
            `
        } else {
            descPrompt += `
                ### Output:
                - Return **only the product description paragraph** — no titles, no introductions, no labels.
                - Do **not** include any preamble like "Here is the description" or any headings.
                - Output must be **just one plain paragraph** of text.
                - Do **not** wrap the response in JSON or escape characters.
            `
        }
        descPrompt = _.trim(descPrompt);
        descPrompt = descPrompt + (_.endsWith(descPrompt, '.') ? '' : '.') + (condition ? ` The condition of the item is ${condition}.` : '') ;
        const prompt = `
           You are an expert product classifier and pricing assistant. Based on the provided product images, extract the following fields for a resale listing.

            ### Color Options:
            Use only colors from the following array when selecting "primary_color" and "secondary_color":
            ["Black", "Blue", "Brown", "Beige", "Cream", "Gold", "Gray", "Green", "Navy", "Orange", "Pink", "Purple", "Red", "Silver", "Yellow", "Tan", "White"]

            ### Output Requirements:
            - Return result as a **strictly valid JSON object** with the following keys:
                - "brand": Use the detected brand or "Unbranded" if unknown
                - "primary_color": Must be one from the provided color array
                - "secondary_color": Optional; include only if a clear second color is visible — must be from the array
                - "original_price": Estimated original retail price in USD (numeric, e.g., 59.99)
                - "resale_price": Recommended resale price in USD based on condition, brand, and style (numeric, e.g., 24.99)
                - "title": SEO-friendly resale title under 80 characters. Must include Gender, Brand, Category, Size, and Colors. Be concise and descriptive.

            ### Instructions:
            - Only include 'secondary_color' if a clear secondary shade is visible.
            - Do not guess colors not in the list — pick the closest match from the provided color array.
            - Always include all other fields.
            - Use your best judgment for price estimation based on typical retail/resale market.
            - Return only the JSON object — no extra text or formatting.

            ### Example JSON Output:
            {
                "brand": "Nike",
                "primary_color": "Black",
                "secondary_color": "White",
                "original_price": 65.00,
                "resale_price": 28.00,
                "title": "Women's Nike Activewear Jacket Black/White Size M"
            }
        `;
        
        const results = await Promise.allSettled([
            aiClient.models.generateContent({
                model: GEN_AI_MODEL, 
                contents: [createUserContent([prompt, ...imageDatas])],
                config
            }), 
            aiClient.models.generateContent({
                model: GEN_AI_MODEL, 
                contents: [createUserContent([descPrompt, ...imageDatas])],
                config: {
                    ...config,
                    responseMimeType: 'text/plain'
                }
            })
        ]);
        if (results[0].status === 'fulfilled') {
            otherText = results[0].value.text;
        }
        if (results[1].status === 'fulfilled') {
            descText = results[1].value.text;
        }
        if (!otherText || !descText) {
            if (!descText && !!descPrompt) {
                throw new Error(Strings.correctDescPrompt)
            } else {
                throw new Error(Strings.retrySmartFilling)
            }
        }
        let description = descText;
        const content = JSON.parse(otherText.replace("```json", "").replace("```", ""));
        return {
            ...content,
            resale_price: (typeof content['resale_price'] !== 'number') ? parseInt(content['resale_price'].match(/\d+/)[0]) : content['resale_price'],
            original_price: (typeof content['original_price'] !== 'number') ? parseInt(content['original_price'].match(/\d+/)[0]) : content['original_price'],
            description,
            primary_color: utils.convertUKColorToUS(content['primary_color']),
            secondary_color: utils.convertUKColorToUS(content['secondary_color'])
        };
    } catch (e) {
        throw e;
    }
}

exports.getApproxCategoryFromImages = async (aiClient, imageDatas, cachedImg, approxDetails, importFrom) => {
    let importMarket;
    if (importFrom) {
        importMarket = importFrom.split("_")[0];
    }

    const categoris = (await fs.readFile(`gemini_apis/poshmark-catalog-us.json`)).toString();

    let responseText;
    try {
        const prompt = `
            You are a product classification assistant.

            Your job is to determine the most accurate:
            - Department (required)
            - Category (required)
            - Subcategory (optional)

            based on the following:
            - A fixed category hierarchy
            - Optional item metadata (title, description, brand, size, market category info)
            - One or more product images

            Only use values from the provided hierarchy. If a subcategory cannot be confidently determined, return 'null'.

            ---

            ### Category Hierarchy:
            ${categoris}

            ---

            ### Item Metadata:
            - Title: ${approxDetails?.title ?? null}
            - Description: ${approxDetails?.description ?? null}
            - Brand: ${approxDetails?.brand ?? null}
            - Size: ${approxDetails?.size ?? null}
            ${importMarket && !!approxDetails?.category ? '- ' + importMarket + ' Market Category Info: ' + approxDetails?.category : ''}
            ---

            ### Response Format (JSON only):
            {
                "department": "...",
                "category": "...",
                "subcategory": null | "..."
            }

            Only return values from the hierarchy. Do not create or infer new categories. Use subcategory only if confidently matched.
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({ 
            model: GEN_AI_MODEL, 
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        if (Array.isArray(responseText)){
            responseText = responseText[0];
        }
        
        return _.join(_.compact([responseText.department, responseText.category, responseText.subcategory]), " > ");
    } catch (e) {
        throw e;
    }
}

exports.getApproxOtherDetailsFromImages = async (aiClient, imageDatas, cachedImg, categoryHierarchy, approxDetails, descPrompt, itemCond) => {
    let responseText;
    try {
        const [departmentName, categoryName, ] = categoryHierarchy.split(" > ");
        let poshmarkCatalog = poshmarkUSCatalog;
        const department = poshmarkCatalog.catalog.departments.find(d => d.display?.toLowerCase() === departmentName.toLowerCase());
        const category = department.categories.find(c => c.display?.toLowerCase() === categoryName.toLowerCase());
        const sizeSets = category.size_sets;
        const sizeHierarchy = sizeSets.map(sizeSet => ({
            name: sizeSet.name,
            sizes: sizeSet.size_systems.us.sizes.map(size => size.display)
        }));

        const detailsPrompt = 
        `You are a product attribute extraction assistant.

        Your goal is to determine these attributes from the product images and any available metadata.

        ---

        ### Attributes to Extract:
        1. size_set_name — name of the size set (e.g., Petite, Standard, Plus, etc.)
        2. us_size — the US size (must come from the selected size set)
        3. brand — the product brand, or "Unbranded" if not confidently known
        4. primary_color — the main visible color of the item
        5. secondary_color — a secondary or accent color if present, otherwise null
        6. original_price — estimated original retail price in USD (numeric, e.g., 65.00)
        7. resale_price — recommended resale price in USD (numeric, e.g., 28.00), based on condition, brand, and market demand
        8. title — SEO-friendly resale title under 80 characters. Must include Gender, Brand, Category, Size, and Colors. Be concise, factual, and descriptive.

        ---

        ### sizeSets Array (Allowed Size Options):
        ${JSON.stringify(sizeHierarchy)}

        ---

        ### Item Information:
        - Title: ${approxDetails?.title ?? null}
        - Description: ${approxDetails?.description ?? null}
        - Imported Size Info: ${approxDetails?.size ?? null}
        - Imported Brand: ${approxDetails?.brand ?? null}
        - Imported Color(s): ${approxDetails?.colors?.join(", ") ?? null}
        - Category: ${categoryHierarchy}

        ---

        ### Output (JSON only):
        {
            "size_set_name": string | null,           // Must match one of sizeSets[].name
            "us_size": string | null,                 // Must be from the selected size_set
            "brand": string,                          // Use "Unbranded" if brand is unclear
            "primary_color": string | null,           // Common color name (e.g., Black, Red, Beige)
            "secondary_color": string | null,         // If none visible, return null
            "original_price": number,                 // Estimated retail price in USD
            "resale_price": number,                   // Suggested resale price in USD
            "title": string                           // SEO-friendly resale title under 80 chars
        }

        ---

        ### Instructions:
        - Use product **images** as the main source of truth.
        - Use optional text (title, description, foreign info) to supplement, not override, visual evidence.
        - For size and size_set_name, only use values present in sizeSets.
        - For brand, if unclear, return "Unbranded".
        - For colors, use common color names. If secondary color is not clearly visible, set it to null.
        - Price estimates should be realistic based on market trends for similar items.
        - Title must be factual, concise, and contain: Gender + Brand + Category + Size + Colors.
        - Output must be **strictly valid JSON** — no extra text, comments, or formatting outside the object.`;
        
        let contents;
        if (cachedImg) {
            contents = [createUserContent(detailsPrompt)];
        } else {
            contents = [createUserContent([detailsPrompt, ...imageDatas])];
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL, 
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        let size, colors;
        if (result.text) {
            responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
            size = `${_.toLower(responseText.size_set_name).replace(/ /g, '_')} > ${responseText.us_size}`
            colors = _.uniq(_.compact([responseText.primary_color, responseText.secondary_color]));
        }
        
        let description = approxDetails?.description;
        if (!description) {
            if (!descPrompt || descPrompt.length < 10) {
                descPrompt = 
                `You are a professional product description writer. Based on the provided product images, write a comprehensive and objective description of the item.

                ### Reference Information (Optional):
                - Title: ${approxDetails?.title ?? responseText.title}
                - Size: ${responseText?.us_size ?? null}
                - Colors: ${colors?.join(', ') ?? null}
                - Brand: ${responseText?.brand ?? null}
                - Condition: ${itemCond ?? null}

                This reference information is for context only — do not assume it is correct if the images contradict it.

                ### Requirements:
                - The description should be **around 70 words** (approximate, not strict).
                - Focus on **visible details**: appearance, materials, dimensions, structure, features, and functionality.
                - Mention any **visible imperfections or signs of wear**.
                - Include brand, model, or sizing info if **clearly visible in the images** or confidently supported by the reference info.
                - Use a **neutral and factual tone** — avoid subjective, emotional, or promotional language.`
            }
            descPrompt = _.trim(descPrompt);
            descPrompt = descPrompt + (_.endsWith(descPrompt, '.') ? '' : '.');
            // descPrompt = descPrompt + `\n\n### Output:
            //     - Return **only the product description paragraph** — no titles, introductions, or labels.
            //     - Do **not** include any preamble like “Here is the description” or any headings.
            //     - Output must be **exactly one plain paragraph** of text.`
            descPrompt = descPrompt + `\n\n### Output:
                - Do **not** include any preamble like “Here is the description” or any headings.
                - Output must be **exactly one plain paragraph** of text.`
            let contents;
            if (cachedImg) {
                contents = [createUserContent(descPrompt)]
            } else {
                contents = [createUserContent([descPrompt, ...imageDatas])]
            }
            const result = await aiClient.models.generateContent({
                model: GEN_AI_MODEL, 
                contents,
                config: {
                    ...config,
                    responseMimeType: 'text/plain',
                    cachedContent: cachedImg
                }
            });
            description = result.text
        }

        return {
            title: approxDetails?.title ?? responseText?.title,
            description,
            size,
            primaryColor: utils.convertUKColorToUS(responseText?.primary_color),
            secondaryColor: utils.convertUKColorToUS(responseText?.secondary_color),
            colors,
            brand: responseText?.brand,
            listingPrice: (typeof responseText?.['resale_price'] !== 'number') ? parseInt(responseText?.['resale_price'].match(/\d+/)[0]) : responseText?.['resale_price'],
            originPrice: (typeof responseText?.['original_price'] !== 'number') ? parseInt(responseText?.['original_price'].match(/\d+/)[0]) : responseText?.['original_price'],
        }
    } catch (e) {
        throw e;
    }
}

exports.getExactCategoryFromPossibleCategories = async (aiClient, imageDatas, cachedImg, possibleCategories, approxDetails) => {
    try {
        const prompt = `
            You are a product categorization assistant.

            Task:
            From the numbered list below, select the single best-matching full category path that describes the product shown in the provided images and optional metadata (title, description, size).

            RULES (must follow exactly):
            1. You MUST return a JSON object with two keys: 
                - "category_index": an integer (1-based) pointing to one of the numbered items below.
                - "category_path": the exact string from the list matching that index.
            2. Do NOT invent, modify, shorten, split, or reformat any listed path. Copy the path verbatim when returning "category_path".
            3. You MUST always choose one category from the list — pick the most appropriate based on available evidence.
            4. If multiple paths are equally valid, choose the most specific one. If still tied, pick the lowest-numbered index.
            5. Use **all provided images and item metadata** (title, description, size) to decide. Do not assume facts not present.
            6. Return only the JSON object. No extra text.

            ---

            ### Item Information:
            - Title: ${approxDetails?.title ?? null}
            - Description: ${approxDetails?.description ?? null}
            - Size: ${approxDetails?.importedSize ?? approxDetails?.size ?? null}

            ---

            ### Available Category Paths:
            ${possibleCategories.map((cate, id) => `${id + 1}. ${cate}`).join('\n')}

            ---

            Output examples (valid):
            {"category_index":1,"category_path":"Clothing > Women > Tops"}
            or
            {"category_index":null,"category_path":null}
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL, 
            contents,
            config: {
                ...config,
                responseMimeType: "text/plain",
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const responseJson = JSON.parse(result.text.replace("```json", "").replace("```", ""))
        return responseJson.category_path;
    } catch (e) {
        throw e;
    }
}

exports.getExactSizeFromPossibleSizes = async (aiClient, imageDatas, cachedImg, possibleSizes) => {
    try {
        const prompt = `
            Given the product shown in the images below, choose the most appropriate size from the list provided.

            ### IMPORTANT:
            - Only return **one string exactly as it appears** in the size options.
            - Some size options include a size set prefix (e.g., "standard >", "petite >"), and some do not — you must include the full string exactly as listed.
            - Do **not** return just the size (like "XL") if the original string includes a prefix (like "standard > XL").
            - Do not reformat, modify, or simplify the size.
            - Do not guess a size not included in the list.
            - If unsure, choose the **closest** matching option as-is from the list.

            ### Size Options:
            ${possibleSizes.map(size => `- ${size}`).join('\n')}

            Use the product images to identify any sizing clues (e.g., labels, tags, scale, fit, etc.).

            ### Output format:
            Just return **one exact size string** from the list. No explanation. No formatting.
        `;
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL, 
            contents,
            config: {
                ...config,
                responseMimeType: "text/plain",
                cachedContent: cachedImg
            }
        });
        return _.trim(result.text?.replace(/"/g, ""), "\n");
    } catch (e) {
        throw e;
    }
}

exports.generateWeight = async (aiClient, imageDatas, cachedImg, approxDetails) => {
    let responseText;
    try {
        const prompt = `
            You are a product weight estimation assistant.

            Your task is to estimate the **weight of an item in ounces (oz)** based on provided product images. Use visual clues like material, thickness, structure, and scale relative to surroundings.

            ---

            ### Inputs:

            - Product Images: Always provided.
            - Optional Metadata:
                - Title: ${approxDetails?.title ?? null}
                - Description: ${approxDetails?.description ?? null}

            ---

            ### Output Format (JSON only):
            {
                "estimated_weight_oz": int | null
            }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        })
        if (!result.text) return null
        responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return responseText.estimated_weight_oz;
    } catch(e) {
        throw e;
    }
}

exports.generateCondition = async (aiClient, conditions, imageDatas, cachedImg, approxDetails) => {
    try {
        const prompt = `
            You are a product quality analyst. Your task is to determine the **condition** of the item shown in the provided images, based on its physical appearance, packaging, wear, and other visual cues.

            You will also be provided:
            - A list of valid condition options (select from these only),
            - A product title (optional),
            - A product description (optional),
            - The item's condition as listed in a foreign market (optional and advisory only).

            ---

            ### Instructions:
            - Carefully review the provided product **images** to assess visible wear, damage, packaging status, cleanliness, or tags.
            - The selected condition must be **exactly one value from the provided condition options list**.
            - If the condition on the foreign market is present, use it as a helpful hint, but rely primarily on image evidence.
            - Do not guess or return a condition outside the list.
            - Match exactly (including spelling, punctuation, and case) from the given array.

            ---

            ### Condition Options:
            ${JSON.stringify(conditions)}

            ### Foreign Market Condition (optional):
            ${approxDetails?.condition ?? null}

            ### Product Title (optional):
            ${approxDetails?.title ?? null}

            ### Product Description (optional):
            ${approxDetails?.description ?? null}

            ---

            ### Output Format (strict JSON):
            {
                "condition": "Very Good"
            }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        })
        if (!result.text) return null;
        const responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return responseText.condition;
    } catch (e) {
        throw e;
    }
}

exports.generateCountryOfItem = async (aiClient, countries, imageDatas, cachedImg, approxDetails) => {
    try {
        const prompt = `
        You are a product sourcing assistant. Your task is to determine the most likely **country of origin** of the product shown in the provided images. You will also receive a list of possible countries to choose from.

        ### Input:
        - A set of product images (always provided).
        - An optional product title and description.
        - A list of valid country options.

        ### Requirements:
        - Use visual clues such as brand labels, packaging language, manufacturing stamps, design style, or regional characteristics to infer the origin.
        - The chosen country **must be exactly one item from the provided country options list**.
        - If the origin is not explicitly visible, infer the most likely source based on material, appearance, and any cultural or branding cues.
        - Do not guess a country outside the provided list.
        - Be objective and avoid assumptions not grounded in visual or textual evidence.

        ### Country Options:
        ${JSON.stringify(countries)}

        ### Product Title (if available):
        ${approxDetails?.title ?? null}

        ### Product Description (if available):
        ${approxDetails?.description ?? null}

        ### Output format (strict JSON):
        {
            "countryOfOrigin": "China"
        }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)];
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        })
        if (!result.text) return null;
        const responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return responseText.countryOfOrigin;
    } catch (e) {
        throw e;
    }
}

exports.getDetailsFromImportedMarket = async (importFrom, inventoryId) => {
    try {
        if (!importFrom || !inventoryId) throw new Error(Strings.errRetry);
        const [importMarket, area] = importFrom.split("_");
        const sql = `SELECT data, categoryName, colorName, conditionName FROM ${importMarket.toLowerCase()}_inventory WHERE inventoryId=? AND area=?`
        const [results] = await promisePool.query(sql, [inventoryId, area]);
        if (results.length === 0) throw new Error(Strings.inventoryDataNotFound);
        const importData = JSON.parse(results[0].data);
        let size, brand, title, description;
        const category = results[0].categoryName.split('>').map(c => _.trim(c)).join(' > ');
        const colors = _.uniq(results[0].colorName?.split(","));
        const condition = results[0].conditionName;
        if (importMarket === MARKETS.poshmark) {
            const { sizes, itemDetails } = importData;
            const { sizeSystem, sizeSetTags, sizeObj } = sizes;
            if (sizeSystem && sizeObj.display) {
                size = _.join(_.compact([sizeSetTags[0], sizeObj.display]), ' > ');
            }
            brand = itemDetails?.brand;
            title = itemDetails?.title;
            description = itemDetails?.description;
        } else if (importMarket === MARKETS.mercari) {
            size = importData.size?.sizeName;
            brand = importData.itemDetails?.brand;
            title = importData.itemDetails?.title;
            description = importData?.itemDetails?.description;
        } else if (importMarket === MARKETS.depop) {
            const { categories } = importData;
            size = categories.sizeLabel
            brand = importData.brandCond?.brand;
            description = importData.description;
        } else if (importMarket === MARKETS.ebay) {
            const { productAspects } = importData;
            if (productAspects?.['Size']) {
                size = _.join(_.compact([productAspects['Size Type']?.[0], productAspects['Size']?.[0]]), ' > ');
            } else if (productAspects?.[`${_.upperCase(area === 'gb' ? 'uk' : area)} Shoe Size`]) {
                size = productAspects?.[`${_.upperCase(area === 'gb' ? 'uk' : area)} Shoe Size`]?.[0];
            }
            brand = productAspects?.['Brand']?.[0];
            title = importData.productDetails?.title;
            description = importData.productDetails?.description;
        } else if (importMarket === MARKETS.grailed) {
            const { categories } = importData;
            if (categories?.pretty_size) {
                size = categories?.pretty_size;
            }
            brand = categories.brands?.[0]?.label;
            title = importData.itemDetails?.title;
            description = importData.itemDetails?.description;
        // } else if (importMarket === MARKETS_NOT_SUPPORT.kidizen) {
        //     const { categories } = importData;
        //     if (categories?.sizeLabel) {
        //         size = _.join(_.compact([categories.size, categories.sizeLabel]), ' > ');
        //     }
        //     brand = categories.brandLabel;
        //     title = importData.itemDetails?.title;
        // } else if (importMarket === MARKETS_NOT_SUPPORT.vinted) {
        //     const { categories } = importData;
        //     if (categories?.sizeLabel) {
        //         size =  _.upperCase(area === 'gb' ? 'uk' : area) + ' ' + categories?.sizeLabel;
        //     }
        //     brand = categories.brandLabel;
        //     title = importData.itemDetails?.title;
        //     description = importData.itemDetails?.description;
        } else if (importMarket === MARKETS.etsy) {
            title = importData.itemDetails?.title;
            description = importData.itemDetails?.description;
        } else if (importMarket === MARKETS.whatnot) {
            const { extraData } = importData;
            size = extraData?.size;
            brand = extraData?.brand;
            title = importData.productDetails?.title;
            description = importData.productDetails?.description;
        }
        return { size, category, brand, colors, title, description, condition };
    } catch (e) {
        return {};
    }
}

/********************* eBay *******************/
exports.generateEbayOtherDetails = async (aiClient, imageDatas, cachedImg, aspectName, aspectValues, approxDetails) => {
    let responseText;
    try {
        let prompt;
        if (aspectValues?.length > 0) {
            if (aspectValues.length === 1) {
                return {
                    [aspectName]: aspectValues[0].localizedValue
                }
            }
            const availableList = aspectValues?.map(val => `- ${val.localizedValue}`).join('\n');
            prompt = `
                You are an expert in product attribute classification.

                Your task is to identify the most appropriate ${aspectName} of the item, based on the provided product **images**, and optionally the **title** and **description**.

                ### Requirements:
                - Select **exactly one** value from the provided list of ${aspectName} values.
                - The output must **exactly match one of the values**, including **spelling, casing, and formatting**.
                - Do **not guess or invent any value** that is not in the list.
                - Use visible or textual clues (e.g., tags, materials, patterns, structure) to determine the most suitable match.

                ### Value Options:
                ${availableList}

                ### Metadata:
                Title: ${approxDetails?.title ?? null}
                Description: ${approxDetails?.description ?? null}

                ### Output Format:
                {
                    "${aspectName}": [EXACT MATCHING VALUE FROM LIST]
                }
            `
        } else {
            prompt = `
                You are a professional product attribute classifier.

                Your task is to identify the most appropriate ${aspectName} of the item based on the product **images**, and optionally the **title** and **description**.

                ### Requirements:
                - Identify the most specific and accurate ${aspectName} you can based on visible details.
                - Use industry-relevant terminology (e.g., "Crew Neck", "Striped", "Cotton", "Abstract Print").
                - The value should be brief, descriptive, and suitable for e-commerce filtering or cataloging.
                - Avoid emotional, subjective, or vague language.
                - If the aspect cannot be confidently determined, return "Unknown".

                ### Metadata:
                Title: ${approxDetails?.title ?? null}
                Description: ${approxDetails?.description ?? null}

                ### Output Format:
                {
                    "${aspectName}": [IDENTIFIED VALUE OR Unknown]
                }
            `
        }
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        responseText[aspectName] = _.trim(responseText[aspectName], "\n");
        return responseText;
    } catch (e) {
        throw e;
    }
}

/********************* Kidizen *******************/
exports.generateKidizenOtherDetails = async (aiClient, imageDatas) => {
    try {
        const prompt = 
        'Given a set of input images, identify the gender (label it as gender) from the provided genders list and estimage the weight of the item in ounce (label it as weight).\n\n' + 
        '**Genders**\n- Girl\n- Boy\n- All genders'
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents: [createUserContent([prompt, ...imageDatas])],
            config
        });
        const responseText = result.text;
        const startIndex = responseText.indexOf('{');
        const endIndex = responseText.indexOf('}');
        if (startIndex !== -1 && endIndex !== -1) {
            const content = JSON.parse(responseText.slice(startIndex, endIndex + 1));
            return content;    
        }
        return null;
    } catch (e) {
        throw e;
    }
}

/********************* Vinted *******************/
exports.generateVintedISBNDetails = async (aiClient, imageDatas, cachedImg) => {
    try {
        const prompt = 
        '**Generative Prompt:**\n\n' + 
        'Given an image of a book cover, identify the ISBN of the book and label it as isbn. The ISBN should be extracted accurately and precisely from the image, even if it is partially obscured or distorted. ' + 
        'The output should be in the format of a 13-digit ISBN, with hyphens separating the four distinct sections of the number. ' + 
        'If the ISBN is not visible in the image, output \"{"isbn": null}\"\n\n' + 
        '**Additional Considerations:**\n\n' + 
        '* Ensure the model can handle images with different lighting conditions, angles, and backgrounds.\n' + 
        '* The model should be able to identify ISBNs from a variety of book cover designs and layouts.\n' + 
        '* Handle images with complex backgrounds and cluttered environments.\n' + 
        '* The model should be able to recognize ISBNs that are printed in different fonts and sizes.\n' + 
        '* Be robust to noise, blur, and other image artifacts.';

        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return responseText?.isbn;
    } catch (e) {
        throw e;
    }
}

exports.generateVintedVideoGameRating = async (aiClient, imageDatas, cachedImg, area) => {
    try {
        const videoGameRatings = await fs.readJSON(`vinted_apis/vinted-video-game-ratings-${area}.json`);
        const gameRatings = videoGameRatings.map(rating => {
            return (
                `* ${rating.title}`
            )
        }).join('\n');
        const prompt = 
        'Given a set of images of video game cover, identify the video game rating and label it as gameRating. The video game rating can be one of the following:\n\n' + gameRatings;
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])] 
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const content = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        if (content?.gameRating) {
            const videoGameRating = videoGameRatings.find(gR => gR.title?.toLowerCase() === content?.gameRating?.toLowerCase());
            return videoGameRating?.id;
        }
        return null;
    } catch(e) {
        console.error("generateVintedVideoGameRating exception: ", e, { APIKey: keys[keyIndex % keys.length] });
        throw e;
    }
}

exports.generateVintedPackageSizeDetails = async (aiClient, imageDatas, cachedImg) => {
    try {
        const packageSizes = [{ title: "Small", id: 1 }, { title: "Medium", id: 2 }, { title: "Large", id: 3 }];
        const prompt = 
        'Given a set of item images, estimate the weight of the item and identify the appropriate package size for shipping.' + 
        'The available package sizes are:\n\n* **Small:** Less than 1.1 lb\n* **Medium:** Less than 2.2 lb\n* **Large:** Less than 4.4 lb\n\n' + 
        'Output:\n\n* { "packageSize": ["Small"/"Medium"/"Large"] }'
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const content = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        if (content?.packageSize) {
            const packageSize = packageSizes.find(pS => {
                if (Array.isArray(content?.packageSize)) {
                    return pS.title?.toLowerCase() === content?.packageSize?.[0]?.toLowerCase()
                } else {
                    return pS.title?.toLowerCase() === content?.packageSize?.toLowerCase()
                }
            })
            return {
                id: packageSize.id,
                title: packageSize.title
            }
        }
        
        return null;
    } catch(e) {
        throw e;
    }
}

/********************* Etsy *******************/
exports.generateEtsyItemUseDetails = async (aiClient, imageDatas, cachedImg, approxDetails) => {
    try {
        const prompt = `
        You are an expert in product classification.

        Use the provided **product images**, and optionally the **title** and **description**, to determine whether the item is a finished product or a supply/tool used to make other products.

        ### Rules:
        - If the item is a **supply or tool used to create or make things**, set "itemUse" to "true".
        - If the item is a **finished product meant for use or consumption**, set "itemUse" to "false".
        - Rely only on visible evidence and the provided metadata. Do not make assumptions beyond the input.

        ### Metadata:
        Title: ${approxDetails?.title ?? null}
        Description: ${approxDetails?.description ?? null}

        ### Output:
        Return the result in JSON format:
        {
            "itemUse": "true"
        }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const content = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return content?.itemUse;
    } catch (e) {
        throw e;
    }
}

exports.generateEtsyItemMakeAtDetails = async (aiClient, imageDatas, cachedImg, approxDetails) => {
    try {
        const dateRanges = [
            {
                label: "Made to order",
                value: "made_to_order",
            },
            {
                label: "2020 - 2026",
                value: "2020_2026",
            },
            {
                label: "2010 - 2019",
                value: "2010_2019",
            },
            {
                label: "2006 - 2009",
                value: "2006_2009",
            },
            {
                label: "Before 2006",
                value: "before_2006",
            },
            {
                label: "2000 - 2005",
                value: "2000_2005",
            },
            {
                label: "1990s",
                value: "1990s",
            },
            {
                label: "1980s",
                value: "1980s",
            },
            {
                label: "1970s",
                value: "1970s",
            },
            {
                label: "1960s",
                value: "1960s",
            },
            {
                label: "1950s",
                value: "1950s",
            },
            {
                label: "1940s",
                value: "1940s",
            },
            {
                label: "1930s",
                value: "1930s",
            },
            {
                label: "1920s",
                value: "1920s",
            },
            {
                label: "1910s",
                value: "1910s",
            },
            {
                label: "1900 - 1909",
                value: "1900s",
            },
        ]
        const prompt = `
            You are an expert in product appraisal and vintage identification.

            Your task is to analyze the provided **product images**, along with the **optional title and description**, and determine the most likely manufacturing date range of the item.

            ### Requirements:
            - Choose the **most appropriate date range** from the list provided.
            - Do **not** invent or guess any date outside the given list.
            - Use visual details such as design, materials, logos, wear, and styles to guide your choice.
            - Use title/description if provided to support identification.

            ### Date Ranges:
            ${dateRanges.map(dR => {
                return (
                    `- ${dR.label}`
                )
            }).join('\n')}

            ### Metadata:
            Title: ${approxDetails?.title ?? null}
            Description: ${approxDetails?.description ?? null}

            ### Output Format:
            {
                "manufacturingDateRange": [EXACT DATE RANGE STRING FROM LIST]
            }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const content = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        return dateRanges.find(dR => dR.label?.toLowerCase() === _.trim(content?.manufacturingDateRange, "\n")?.toLowerCase())?.value;
    } catch (e) {
        throw e;
    }
}

exports.generateEtsyTypeDetails = async (aiClient, imageDatas, cachedImg, approxDetails) => {
    try {
        const prompt = `
        You are a professional product classifier.

        Your task is to identify whether the item is a **Physical** or **Digital** product.

        Use the provided **product images**, and optionally the **title and description**, to make your determination.

        ### Definitions:
        - A **Physical** product is a tangible item that exists in the real world and can be touched or held.
        - A **Digital** product is an intangible item delivered electronically, such as a file, software, license, or media download.

        ### Metadata:
        Title: ${approxDetails?.title ?? null}
        Description: ${approxDetails?.description ?? null}

        ### Output Format:
        {
            "productType": "Physical"
        }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)];
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        let content = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        if (Array.isArray(content)) {
            content = content[0];
        }
        return content?.productType?.toLowerCase();
    } catch (e) {
        throw e;
    }
}

exports.generateDimensions = async (aiClient, imageDatas, cachedImg, approxDetails) => {
    try {
        const dimensionPrompt = `
            You are a product measurement assistant. Based on the provided product images and the optional item description below, estimate the **folded package dimensions** of the item — i.e., the compact size it would be when folded for shipping or storage.

            ### Requirements:
            - The dimensions must reflect the item in its **folded state**, as typically packaged or stored.
            - Return only **numeric values in inches**, rounded to the nearest 0.1 inch.
            - Output keys must be:
                - "length" (longest folded side),
                - "width" (side-to-side in folded state),
                - "height" (stacked/folded thickness).
            - Use visible clues such as size tags, human hands, labels, hangers, or background objects for scale.
            - Use the description only if it provides measurable hints.
            - If unsure, provide your **best visual estimate** — do not invent unrealistic values.

            ### Item Description:
            ${approxDetails?.description ?? null}

            ### Output format (JSON only):
            {
                "length": 12.5,
                "width": 8.3,
                "height": 2.0
            }
        `
        let contents;
        if (cachedImg) {
            contents = [createUserContent(dimensionPrompt)]
        } else {
            contents = [createUserContent([dimensionPrompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        })
        if (!result.text) return null;
        let dimensionContent = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        
        return {
            length: `${Math.round(dimensionContent?.length < 1 ? 1 : dimensionContent?.length)}`,
            width:  `${Math.round(dimensionContent?.width < 1 ? 1 : dimensionContent?.width)}`,
            height: `${Math.round(dimensionContent?.height < 1 ? 1 : dimensionContent?.height)}`
        }
    } catch (e) {
        throw e;
    }
}

exports.generateBasicDetailsForSmartFilling = async (req, res) => {
    const form = new multiparty.Form();
    form.parse(req, async (err, fields, files) => {
        if (err) return res.status(400).json({ success: false, message: err.message });
        const s3Keys = fields.s3Keys;
        if (!files.file?.length && s3Keys.length === 0) return res.status(400).json({ success: false, message: "File data is required" });
        let inventoryId = fields.inventoryId?.[0];
        if (!inventoryId) {
            inventoryId = utils.makeId(8);
        }
        
        let username = null;
        try {
            let userId = null;
            if (inventoryId && fields.importFrom?.[0]) {
                const importFrom = fields.importFrom[0];
                if (importFrom?.includes("_")) {
                    const [importMarket, area] = importFrom.split("_");
                    if (importMarket && area) {
                        const sql = `SELECT userId FROM ${importMarket.toLowerCase()}_inventory WHERE inventoryId=? LIMIT 1`;
                        const [results] = await promisePool.query(sql, [inventoryId]);
                        if (results.length > 0 && results[0].userId) {
                            userId = results[0].userId;
                        }
                    }
                }
            }
            if (userId) {
                const [userResults] = await promisePool.query('SELECT username FROM users WHERE id=?', [userId]);
                if (userResults.length > 0 && userResults[0].username) {
                    username = userResults[0].username;
                }
            }
        } catch (err) {
            console.log("Failed to get username for logging: ", err);
        }
        
        const parentDir = 'public/assets/inventory/' + inventoryId;
        await fs.ensureDir(parentDir);

        let filePaths = await Bluebird.map(_.compact(_.concat(files.file, s3Keys)), async (file) => {
            try {
                let fileName = file.originalFilename || file;
                fileName = _.last(_.split(fileName, '/'));
                const fileExt = _.last(fileName.split('.'));
                const isVideoFile = VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
                const isImageFile = IMAGE_EXTENSIONS.includes(_.toLower(fileExt));

                if (isVideoFile) {
                    return null;
                } else if (isImageFile) {
                    if (file.originalFilename) {
                        const moveToPath = parentDir + '/' + file.originalFilename;
                        await fs.rename(file.path, moveToPath)
                        return moveToPath;
                    } else {
                        const signedUrl = await utils.getS3SignedUrl(file);
                        const fileName = utils.makeId(8) + ".jpg";
                        await utils.downloadFile(signedUrl, parentDir, fileName);
                        const filePath = parentDir + "/" + fileName;
                        const resizedFilePath = filePath.replace(".jpg", "_resized.webp");
                        await sharp(filePath).resize(360).toFormat('webp').toFile(resizedFilePath)
                        fs.rm(filePath);
                        return resizedFilePath;
                    }
                }
            } catch (e) {
                return null;
            }
        }, { concurrency: 10 });
        filePaths = _.compact(filePaths);
        const importFrom = fields.importFrom?.[0];
        const descPrompt = fields.descPrompt?.[0];
        const condition = fields.condition?.[0];

        let retryCount = 0;
        while (true) {
            const aiCliendId = keyIndex % keys.length;
            const aiClient = this.getGenAIClient(aiCliendId);
            let imageDatas = await Bluebird.map(filePaths, filePath => aiClient.files.upload({ file: filePath }));
            imageDatas = imageDatas.map(img => createPartFromUri(img.uri, img.mimeType))
            let cachedImg;
            try {
                // Cache the images
                cachedImg = await aiClient.caches.create({
                    model: GEN_AI_MODEL,
                    config: { 
                        contents: imageDatas,
                        ttl: '180s'
                    }
                });
            } catch (e) {}
            try {
                let approxDetails = await this.getDetailsFromImportedMarket(importFrom, fields.inventoryId?.[0]);
                let approxCategory = await this.getApproxCategoryFromImages(aiClient, imageDatas, cachedImg?.name, approxDetails, importFrom);
                const itemDetails = await this.getApproxOtherDetailsFromImages(aiClient, imageDatas, cachedImg?.name, approxCategory, approxDetails, descPrompt, condition);
                itemDetails['category'] = approxCategory;
                itemDetails['importedSize'] = approxDetails?.size;
                return res.json({ 
                    success: true, 
                    data: { 
                        imageDir: parentDir, 
                        filePaths,
                        itemDetails, 
                        cachedImg: cachedImg?.name, 
                        imageDatas, 
                        aiIndex: aiCliendId 
                    } 
                })
            } catch (e) {
                let errorData = {};
                try {
                    if (typeof e.message === 'string' && e.message.trim().startsWith('{')) {
                        errorData = JSON.parse(e.message);
                    }
                } catch {}
                
                const errorCode = errorData?.error?.code || e.response?.status;
                const errorStatus = errorData?.error?.status || '';
                const errorMessage = errorData?.error?.message || e.message || '';
                const messageStr = e.message || '';
                
                if (retryCount < 3 && 
                    (messageStr.includes("500 Internal Server Error") || 
                    messageStr.includes("503 Service Unavailable") ||
                    errorCode === 503 ||
                    errorStatus === "UNAVAILABLE" ||
                    errorMessage.includes("overloaded") ||
                    messageStr.includes("Too Many Requests") || 
                    messageStr.includes("You exceeded your current quota, please check your plan and billing details."))) {
                    retryCount ++;
                    keyIndex ++;
                    continue;
                }
                console.log("generateBasicDetailsForSmartFilling exception: ", e, { inventoryId, APIKey: keys[keyIndex % keys.length] });
                if (username) {
                    utils.writeLog('SF_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'generateBasicDetailsForSmartFilling', inventoryId, APIKey: keys[keyIndex % keys.length], retryCount }));
                }
                return res.status(400).json({ success: false, message: e.message });
            }
        }
    })
}

exports.generateDetailsFromImage = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId']);
    if (!validateResp.success) return res.status(400).json(validateResp);
    const { userId, s3Keys: allS3Keys, imagesUploaded, market, importFrom, inventoryId, condition, descPrompt } = req.body;
    let username = null;
    try {
        const [userResults] = await promisePool.query('SELECT username FROM users WHERE id=?', [userId]);
        if (userResults.length > 0 && userResults[0].username) {
            username = userResults[0].username;
        }
    } catch (err) {
        console.log("Failed to get username for logging: ", err);
    }
    let s3Keys = allS3Keys;
    const imagesToUploadCount = imagesUploaded?.length ?? 0;
    if (((s3Keys?.length ?? 0) + imagesToUploadCount) > 16) {
        s3Keys = _.take(s3Keys, 16 - imagesToUploadCount);
    }
    if (!imagesUploaded?.length) return res.status(400).json({ success: false, message: Strings.errRetry });
    let retryCount = 0;
    let exactDetails;
    while(true) {
        try {
            const aiClient = this.getGenAIClient(keyIndex);
            let imageDatas = await Bluebird.map(imagesUploaded, imagePath => aiClient.files.upload({ file: imagePath }));
            imageDatas = imageDatas.map(img => createPartFromUri(img.uri, img.mimeType))
            
            let content;
            if (!market) {
                content = await this.generatePrimaryDetailsFromGemini(aiClient, imageDatas, condition, descPrompt);
            } else {
                const [marketName, area] = market.split("_");
                if (!exactDetails) {
                    let approxDetails = await this.getDetailsFromImportedMarket(importFrom, inventoryId);
                    if (!approxDetails?.condition && condition) {
                        approxDetails['condition'] = condition;
                    }
                    
                    // Generate category hierarchy from the images and approx details from import market
                    let approxCategory = await this.getApproxCategoryFromImages(aiClient, imageDatas, null, approxDetails, importFrom);
                    const approxOthers = await this.getApproxOtherDetailsFromImages(aiClient, imageDatas, null, approxCategory, approxDetails);
                    
                    approxDetails = { ...approxDetails, importedSize: approxDetails?.size, category: approxCategory, ...approxOthers }
                    const sourceMarket = `${MARKETS.poshmark}_us`;
                    
                    if (!approxDetails.category) {
                        return res.status(400).json({ success: false, message: Strings.errRetry });
                    }
                    let resp = await axios.post(process.env.CROSSLISTING_AUTH_URL + '/getCategorySizeMappings', { 
                        userId,
                        sourceMarket, 
                        targetMarket: market,
                        approxCategory: approxDetails.category,
                        approxSize: approxDetails.size
                    });
                    let { categories: possibleCategories, sizes: possibleSizes } = resp.data.data;
                    
                    const getExactCategory = async () => {
                        if (possibleCategories.length === 1) {
                            return possibleCategories[0];
                        }
                        const exactCategory = await this.getExactCategoryFromPossibleCategories(aiClient, imageDatas, null, possibleCategories, approxDetails);
                        return exactCategory;
                    }

                    const getExactSize = async () => {
                        if (possibleSizes.length === 1) {
                            return possibleSizes[0];
                        }
                        let exactSize = await this.getExactSizeFromPossibleSizes(aiClient, imageDatas, null, possibleSizes);
                        return exactSize;
                    }

                    const [exactCategory, exactSize] = await Promise.all([getExactCategory(), getExactSize()]);
                    console.log("Possible categories: ", possibleCategories, exactCategory, market)
                    exactDetails = { ...approxDetails, category: exactCategory, size: exactSize }
                }
                
                if (marketName === MARKETS.poshmark) {
                    content = await this.generatePoshmarkDetails(aiClient, exactDetails.category, area, exactDetails);
                } else if (marketName === MARKETS.mercari) {
                    content = await this.generateMercariDetails(aiClient, exactDetails.category, exactDetails, imageDatas, null);
                } else if (marketName === MARKETS.depop) {
                    content = await this.generateDepopDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, null);
                } else if (marketName === MARKETS.ebay) {
                    const ebayUserId = req.body.ebayUserId;
                    content = await this.generateEbayDetails(aiClient, ebayUserId, exactDetails.category, area, exactDetails, imageDatas, null);
                // } else if (marketName === MARKETS_NOT_SUPPORT.kidizen) {
                //     content = await this.generateKidizenDetails(aiClient, exactDetails.category, exactDetails, imageDatas);
                } else if (marketName === MARKETS.grailed) {
                    content = await this.generateGrailedDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, null);
                // } else if (marketName === MARKETS_NOT_SUPPORT.vinted) {
                //     content = await this.generateVintedDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, null);
                } else if (marketName === MARKETS.etsy) {
                    content = await this.generateEtsyDetails(aiClient, exactDetails.category, imageDatas, exactDetails, null);
                } else if (marketName === MARKETS.whatnot) {
                    const wnUserId = req.body.wnUserId;
                    content = await this.generateWhatnotDetails(aiClient, wnUserId, exactDetails.category, exactDetails, imageDatas, null);
                }
            }

            if (!content) {
                return res.status(400).json({ success: false, message: Strings.errRetry })
            }
            return res.json({ success: true, data: content });
        } catch (e) {
            if (retryCount < 3 && 
                (e.message.includes("500 Internal Server Error") || 
                e.message.includes("503 Service Unavailable") || 
                e.message.includes("Too Many Requests") || 
                e.message.includes("You exceeded your current quota, please check your plan and billing details."))) {
                retryCount ++;
                keyIndex ++;
                continue;
            }
            console.log("generateDetailsFromImage exception: ", e, { inventoryId, APIKey: keys[keyIndex % keys.length] });
            if (username) {
                utils.writeLog('SF_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'generateDetailsFromImage', inventoryId, APIKey: keys[keyIndex % keys.length], retryCount, market }));
            }
            return res.status(400).json({ success: false, message: e.message });
        }
    }
}

exports.generateMarketDetailsFromImage = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId']);
    if (!validateResp.success) return res.status(400).json(validateResp);
    let { userId, market, approxDetails, filePaths, imageDatas, aiIndex, cachedImg } = req.body;
    let username = null;
    try {
        const [userResults] = await promisePool.query('SELECT username FROM users WHERE id=?', [userId]);
        if (userResults.length > 0 && userResults[0].username) {
            username = userResults[0].username;
        }
    } catch (err) {
        console.log("Failed to get username for logging: ", err);
    }
    if (!cachedImg && !imageDatas?.length) return res.status(400).json({ success: false, message: Strings.errRetry });
    if (!approxDetails.category) res.status(400).json({ success: false, message: Strings.errRetry });
    let retryCount = 0;
    let content, exactDetails;
    const aiClient = this.getGenAIClient(aiIndex);
    while(true) {
        try {
            if (retryCount > 0) {
                imageDatas = await Bluebird.map(filePaths, filePath => aiClient.files.upload({ file: filePath }));
                imageDatas = imageDatas.map(img => createPartFromUri(img.uri, img.mimeType))
                try {
                    cachedImg = null;
                    // Cache the images
                    cachedImg = await aiClient.caches.create({
                        model: GEN_AI_MODEL,
                        config: { 
                            contents: imageDatas,
                            ttl: '180s'
                        }
                    });
                } catch (e) {}
            }
            const [marketName, area] = market.split("_");
            if (!exactDetails) {
                let resp = await axios.post(process.env.CROSSLISTING_AUTH_URL + '/getCategorySizeMappings', { 
                    userId,
                    sourceMarket: `${MARKETS.poshmark}_us`, 
                    targetMarket: market,
                    approxCategory: approxDetails.category,
                    approxSize: approxDetails.size
                });
                let { categories: possibleCategories, sizes: possibleSizes } = resp.data.data;

                const getExactCategory = async () => {
                    if (possibleCategories.length === 1) {
                        return possibleCategories[0];
                    }
                    const exactCategory = await this.getExactCategoryFromPossibleCategories(aiClient, imageDatas, cachedImg, possibleCategories, approxDetails);
                    return exactCategory;
                }

                const getExactSize = async () => {
                    if (possibleSizes.length === 1) {
                        return possibleSizes[0];
                    }
                    let exactSize = await this.getExactSizeFromPossibleSizes(aiClient, imageDatas, cachedImg, possibleSizes);
                    return exactSize;
                }

                const [exactCategory, exactSize] = await Promise.all([getExactCategory(), getExactSize()]);
                exactDetails = { ...approxDetails, category: exactCategory, size: exactSize }
            }

            if (marketName === MARKETS.poshmark) {
                content = await this.generatePoshmarkDetails(aiClient, exactDetails.category, area, exactDetails);
            } else if (marketName === MARKETS.mercari) {
                content = await this.generateMercariDetails(aiClient, exactDetails.category, exactDetails, imageDatas, cachedImg);
            } else if (marketName === MARKETS.depop) {
                content = await this.generateDepopDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, cachedImg);
            } else if (marketName === MARKETS.ebay) {
                const ebayUserId = req.body.ebayUserId;
                content = await this.generateEbayDetails(aiClient, ebayUserId, exactDetails.category, area, exactDetails, imageDatas, cachedImg);
            // } else if (marketName === MARKETS_NOT_SUPPORT.kidizen) {
            //     content = await this.generateKidizenDetails(aiClient, exactDetails.category, exactDetails, imageDatas);
            } else if (marketName === MARKETS.grailed) {
                content = await this.generateGrailedDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, cachedImg);
            // } else if (marketName === MARKETS_NOT_SUPPORT.vinted) {
            //     content = await this.generateVintedDetails(aiClient, exactDetails.category, area, exactDetails, imageDatas, cachedImg);
            } else if (marketName === MARKETS.etsy) {
                content = await this.generateEtsyDetails(aiClient, exactDetails.category, imageDatas, exactDetails, cachedImg);
            } else if (marketName === MARKETS.whatnot) {
                const wnUserId = req.body.wnUserId;
                content = await this.generateWhatnotDetails(aiClient, wnUserId, exactDetails.category, exactDetails, imageDatas, cachedImg);
            }
            if (!content) {
                return res.status(400).json({ success: false, message: Strings.errRetry })
            }
            return res.json({ success: true, data: content });
        } catch (e) {
            if (retryCount < 3 && 
                (e.message.includes("500 Internal Server Error") || 
                e.message.includes("503 Service Unavailable") || 
                e.message.includes("Too Many Requests") || 
                e.message.includes("You exceeded your current quota, please check your plan and billing details."))) {
                retryCount ++;
                aiIndex ++;
                continue;
            }
            console.log("generateMarketDetailsFromImage exception: ", e);
            if (username) {
                utils.writeLog('SF_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'generateMarketDetailsFromImage', market, APIKey: keys[aiIndex % keys.length], retryCount }));
            }
            return res.status(400).json({ success: false, message: e.message });
        } finally {
            if (cachedImg?.name) {
                await aiClient.caches.delete({ name: cachedImg?.name });
            }
        }
    }
}

exports.generatePoshmarkDetails = async (aiClient, categoryHierarchy, area, approxDetails) => {
    // Generate categories
    const [departmentName, categoryName, subCategoryName] = categoryHierarchy.split(" > ");
    let poshmarkCatalog = poshmarkUSCatalog;
    if (area === 'ca') {
        poshmarkCatalog = poshmarkCACatalog;
    }
    const department = poshmarkCatalog.catalog.departments.find(d => d.display?.toLowerCase() === departmentName.toLowerCase());
    const departmentId = department?.id;
    const category = department.categories.find(c => c.display?.toLowerCase() === categoryName.toLowerCase());
    const categoryId = category.id;
    const subCategory = category?.category_features.find(c => c.display?.toLowerCase() === subCategoryName?.toLowerCase());
    const subCategoryId = subCategory?.id;
    const categoryDetails = {
        departmentName,
        categoryName,
        subCategoryName,
        departmentId,
        categoryId,
        subCategoryId
    }

    // Generate sizes
    const sizeSets = category.size_sets;
    let sizeDetails;
    if (sizeSets?.length === 1 && sizeSets[0].size_systems.us.sizes.length === 1) {
        const sizeSet = category.size_sets[0];
        const sizeObj = sizeSet.size_systems['us'].sizes?.[0];
        sizeDetails = {
            sizeSystem: 'us',
            sizeSetTags: sizeSets[0].tags,
            sizeObj: {
                id: sizeObj.id,
                display: sizeObj.display,
                size_system: sizeObj.size_system,
                display_with_size_system: sizeObj.display_with_size_system,
            }
        }
    } else {
        if (approxDetails.size) {
            try {
                const approxSizeDetails = approxDetails.size.split(" > ");
                let approxSizeName = approxDetails.size;
                let approxSizeSetName = null;
                if (approxSizeDetails.length > 1) {
                    approxSizeSetName = approxSizeDetails[0];
                    approxSizeName = approxSizeDetails[1];
                    if (sizeSets.findIndex(set => !!set.tags.includes(approxSizeSetName)) === -1) {
                        approxSizeSetName = null;
                    }
                }
                const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.poshmark, category: categoryHierarchy } });
                let sizeVectors = sizeEmbeddingsResp.data.data;
                if (!sizeVectors || sizeVectors.length === 0) {
                    sizeVectors = await Promise.all(
                        _.flatten(sizeSets.map(sizeSet => {
                            return sizeSet.size_systems['us'].sizes.map(size => {
                                return new Promise(async (res, rej) => {
                                    try {
                                        const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${sizeSet.name} ${size.display}`, `Item size ${sizeSet.name} ${size.display}`)
                                        res({ size: { sizeSetTags: sizeSet.tags, size }, embedding: embedding.embeddings[0].values })
                                    } catch (e) {
                                        rej(e);
                                    }
                                })
                                
                            })
                        }))
                    )
                    axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.poshmark, category: categoryHierarchy });
                }
                const size = sizeVectors.find(s => s.size.sizeSetTags.includes(approxSizeSetName) && s.size.size.display === approxSizeName)
                if (size) {
                    sizeDetails = {
                        sizeSystem: 'us',
                        sizeSetTags: size.size.sizeSetTags,
                        sizeObj: {
                            id: size.size.size.id,
                            display: size.size.size.display,
                            size_system: size.size.size.size_system,
                            display_with_size_system: size.size.size.display_with_size_system
                        }
                    }
                } else {
                    const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${_.join(_.compact([_.upperFirst(approxSizeSetName), approxSizeName]), ' ')}`)
                    const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
                    const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                    if (index !== -1) {
                        const { size } = sizeVectors[index];
                        sizeDetails = {
                            sizeSystem: 'us',
                            sizeSetTags: size.sizeSetTags,
                            sizeObj: {
                                id: size.size.id,
                                display: size.size.display,
                                size_system: size.size.size_system,
                                display_with_size_system: size.size.display_with_size_system,
                            }
                        }
                    }
                }
            } catch (e) {}
        }
    }
    return { category: categoryDetails, size: sizeDetails };
}

exports.generateMercariDetails = async (aiClient, categoryHierarchy, approxDetails, imageDatas, cachedImg) => {
    const [departmentName, categoryName, subCategoryName] = categoryHierarchy.split(" > ");
    let departmentId = mercariCategories.find(c => !c.parentId && c.name?.toLowerCase() === departmentName.toLowerCase())?.id;
    const categories = mercariCategories.filter(c => c.parentId === departmentId);
    const categoryId = categories?.find(c => c.name?.toLowerCase() === categoryName.toLowerCase())?.id;
    const subCategories = mercariCategories.filter(c => c.parentId === categoryId);
    const subCategory = subCategories?.find(c => c.name?.toLowerCase() === subCategoryName.toLowerCase());
    const subCategoryId = subCategory?.id
    const categoryDetails = {
        departmentName,
        categoryName,
        subCategoryName,
        departmentId, 
        categoryId,
        subCategoryId,
    }
    const categorySizes = mercariSizes.filter(mSize => mSize.itemSizeGroupId === subCategory?.itemSizeGroupId);
    const promises = [];
    promises.push(new Promise(async (resolve) => {
        // Generate size
        if (!approxDetails?.size) {
            return resolve(null);
        }
        if (categorySizes.length === 0) {
            return resolve(null);
        }
        
        if (categorySizes.length === 1) {
            return resolve({
                sizeId: categorySizes[0]?.id,
                sizeName: categorySizes[0]?.name
            })
        }
        try {
            // For jeans (waist measurements), parse waist from description
            let sizeToMatch = approxDetails.size;
            if (subCategory?.itemSizeGroupId === 3 && approxDetails?.description) {
                const waistMatch = approxDetails.description.match(/\bwaist\s*:?\s*(\d+)\s*(?:in\.?|inch|inches)?/i);
                if (waistMatch) {
                    const waistSize = parseInt(waistMatch[1]);
                    const waistOption = categorySizes.find(s => {
                        const match = s.name.match(/(\d+)\s*in\.?/);
                        return match && parseInt(match[1]) === waistSize;
                    });
                    if (waistOption) return resolve({ sizeId: waistOption.id, sizeName: waistOption.name });
                    sizeToMatch = `${waistSize} in.`;
                }
            }
            const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.mercari, category: categoryHierarchy } });
            let sizeVectors = sizeEmbeddingsResp.data.data;
            if (!sizeVectors || sizeVectors.length === 0) {
                sizeVectors = await Promise.all(categorySizes.map(size => new Promise(async (res, rej) => {
                    try {
                        const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size.name}`, `Item size ${size.name}`);
                        res({ size, embedding: embedding.embeddings[0].values })
                    } catch (e) {
                        rej(e);
                    }
                })))
                axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.mercari, category: categoryHierarchy })
            }
            const size = sizeVectors.find(s => s.size.name === sizeToMatch)
            if (size) {
                return resolve({
                    sizeId: size.size.id,
                    sizeName: size.size.name
                })
            }
            const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${sizeToMatch}`);
            const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
            const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
            if (index !== -1) {
                const { size } = sizeVectors[index];
                resolve({
                    sizeId: size.id,
                    sizeName: size.name
                })
            }
        } catch (e) {resolve(null)}
    }));
    
    promises.push(new Promise(async (resolve) => {
        try {
            resolve(await this.generateWeight(aiClient, imageDatas, cachedImg, approxDetails))
        } catch (e) {
            resolve(null);
        }
    }))

    promises.push(new Promise(async (resolve) => {
        try {
            const conditions = [
                { label: "New (New with tags)", value: 1 },
                { label: "Like new (New without tags)", value: 2 },
                { label: "Good (Gently used)", value: 3 },
                { label: "Fair (Used)", value: 4 },
                { label: "Poor", value: 5 }
            ]
            const conditionMap = {
                'pre-owned': 'Good (Gently used)',
                'preowned': 'Good (Gently used)',
                'pre owned': 'Good (Gently used)',
                'used': 'Fair (Used)',
                'like new': 'Like new (New without tags)',
                'new with tags': 'New (New with tags)',
                'new without tags': 'Like new (New without tags)',
                'excellent': 'Like new (New without tags)',
                'very good': 'Good (Gently used)',
                'good': 'Good (Gently used)',
                'fair': 'Fair (Used)',
                'poor': 'Poor'
            };
            let mappedCondition = approxDetails?.condition ? conditionMap[approxDetails.condition.toLowerCase().trim()] : null;
            if (mappedCondition) {
                const exactMatch = conditions.find(c => c.label.toLowerCase() === mappedCondition.toLowerCase());
                if (exactMatch) return resolve(exactMatch.value);
            }
            const condLabel = await this.generateCondition(aiClient, conditions.map(c => c.label), imageDatas, cachedImg, { ...approxDetails, condition: mappedCondition || approxDetails?.condition })
            resolve(conditions.find(c => c.label === condLabel)?.value);
        } catch (e) {
            resolve(null);
        }
    }))
    const results = await Promise.allSettled(promises);
    let sizeDetails, weightDetails, conditionDetails;
    if (results[0].status === 'fulfilled') {
        sizeDetails = results[0].value;
    }
    if (results[1].status === 'fulfilled') {
        weightDetails = results[1].value;
    }
    if (results[2].status === 'fulfilled') {
        conditionDetails = results[2].value;
    }
    return {
        category: categoryDetails,
        size: sizeDetails,
        weight: weightDetails,
        brand: approxDetails?.brand,
        condition: conditionDetails
    }
}

exports.generateDepopDetails = async (aiClient, categoryHierarchy, area, approxDetails, imageDatas, cachedImg) => {
    const [departmentName, categoryName, subCategoryName] = categoryHierarchy.split(" > ");
    const departmentId = _.lowerFirst(departmentName);
    const category = depopAttributes.group.find(g => g.name_i18n['en-US']?.toLowerCase() === categoryName?.toLowerCase() || g.name_i18n.en?.toLowerCase() === categoryName?.toLowerCase());
    const categoryId = category?.id;
    const subCategory = category.product_types?.find(g => g.name_i18n['en-US']?.toLowerCase() === subCategoryName?.toLowerCase() || g.name_i18n.en?.toLowerCase() === subCategoryName?.toLowerCase());
    const legacyCateIds = subCategory.legacy_category_id;
    const subCategoryId = subCategory?.id;
    const categoryDetails = {
        departmentName,
        categoryName,
        subCategoryName,
        departmentId,
        categoryId,
        subCategoryId
    }
    const promises = [];
    promises.push(new Promise(async (resolve) => {
        // Generate size details
        let legacyCateId = null;
        if (departmentId === "womenswear") {
            legacyCateId = legacyCateIds.female_id;
        } else if (departmentId === "menswear") {
            legacyCateId = legacyCateIds.male_id;
        } else if (departmentId === "kidswear") {
            legacyCateId = legacyCateIds.kids_id;
        }

        const variantSetId = depopCategories.categories.category.find(c => c.categoryId === legacyCateId)?.variantSetId;
        if (!variantSetId) {
            return resolve(null);
        }
        let country = 'US';
        if (area === 'gb') {
            country = 'GB';
        }
        const vSet = depopCategories.variantSet.find(vS => vS.country === country && vS.variantSetId === variantSetId);
        if (!vSet.variant) {
            return resolve(null);
        }
        
        const sizes = vSet.variant;
        if (sizes.length === 0) {
            return resolve(null);
        }
        if (sizes.length === 1) {
            return resolve(sizes[0])
        }
        if (!approxDetails?.size) {
            return resolve(null);
        }
        try {
            const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.depop, category: categoryHierarchy } });
            let sizeVectors = sizeEmbeddingsResp.data.data;
            if (!sizeVectors || sizeVectors.length === 0) {
                sizeVectors = await Promise.all(sizes.map(size => new Promise(async (res, rej) => {
                    try {
                        const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size.text}`, `Item size ${size.text}`);
                        res({ size, embedding: embedding.embeddings[0].values })
                    } catch (e) {
                        rej(e);
                    }
                })))
                axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.depop, category: categoryHierarchy });
            }
            const size = sizeVectors.find(s => s.size.text === approxDetails.size);
            if (size) {
                return resolve(size.size);
            }
            const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxDetails.size}`);
            const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
            const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
            if (index === -1) {
                return resolve(null);
            }
            return resolve(sizeVectors[index].size)
        } catch (e) {
            return resolve(null);
        }
    }))

    promises.push(new Promise(async (resolve) => {
        try {
            resolve(await this.generateWeight(aiClient, imageDatas, cachedImg, approxDetails))
        } catch (e) {
            resolve(null);
        }
    }))

    promises.push(new Promise(async (resolve) => {
        try {
            const DEPOP_CONDITIONS = [
                { label: "Brand new", value: "brand_new" },
                { label: "Like new", value: "used_like_new" },
                { label: "Used - Excellent", value: "used_excellent" },
                { label: "Used - Good", value: "used_good" },
                { label: "Used - Fair", value: "used_fair" }
            ]
            const condLabel = await this.generateCondition(aiClient, DEPOP_CONDITIONS.map(c => c.label), imageDatas, cachedImg, approxDetails);
            resolve(DEPOP_CONDITIONS.find(c => c.label === condLabel)?.value);
        } catch (e) {
            resolve(null);
        }
    }))
    
    let sizeDetails, weightDetails, conditionDetails;
    const results = await Promise.allSettled(promises);
    if (results[0].status === 'fulfilled') {
        sizeDetails = results[0].value;
    }
    if (results[1].status === 'fulfilled') {
        weightDetails = results[1].value;
    }
    if (results[2].status === 'fulfilled') {
        conditionDetails = results[2].value;
    }
    return {
        category: categoryDetails,
        size: sizeDetails,
        brand: approxDetails?.brand,
        weight: weightDetails,
        condition: conditionDetails
    }
}

exports.generateEbayDetails = async (aiClient, ebayUserId, categoryHierarchy, area, approxDetails, imageDatas, cachedImg) => {
    const sql = `SELECT * FROM ebay_categories_${area}`;
    const [categories] = await promisePool.query(sql);
    const hierarchyArray = categoryHierarchy.split(" > ");
    let leafCategoryName, leafCategoryId, categoryParentId;
    let categoryLvl = 1;
    while(categoryLvl <= hierarchyArray.length) {
        const category = categories.find(c => {
            if (categoryParentId) {
                return c.categoryLevel === categoryLvl && c.categoryParentId === categoryParentId && c.categoryName?.toLowerCase() === hierarchyArray?.[categoryLvl - 1]?.toLowerCase()
            } else {
                return c.categoryLevel === categoryLvl && c.categoryName?.toLowerCase() === hierarchyArray?.[categoryLvl - 1]?.toLowerCase()
            }
        });
        
        if (category?.categoryId) {
            categoryParentId = category?.categoryId;
            if (category?.leafCategory) {
                leafCategoryId = category?.categoryId;
                leafCategoryName = hierarchyArray?.[categoryLvl - 1];
                break;
            }
            categoryLvl ++;
            continue;
        }
        break;
    }
    const categoryDetails = {
        fullPath: hierarchyArray,
        categoryId: leafCategoryId,
        categoryName: leafCategoryName
    }
    
    const promises = [];
    promises.push(new Promise(async (resolve) => {
        try {
            resolve(await this.generateWeight(aiClient, imageDatas, cachedImg, approxDetails));
        } catch (e) {
            resolve(null);
        }
    }))
    promises.push(new Promise(async (resolve) => {
        try {
            resolve(await this.generateDimensions(aiClient, imageDatas, cachedImg, approxDetails));
        } catch (e) {
            resolve(null);
        }
    }))


    if (leafCategoryId && ebayUserId) {
        const { aspects } = await ebayAPIs.getItemAspectsForCategory(ebayUserId, leafCategoryId);
        if (aspects) {
            const requiredAspects = aspects.filter(aspect => aspect.aspectConstraint.aspectRequired);
            if (requiredAspects?.length > 0) {
                promises.push(Promise.allSettled(requiredAspects.map(aspect => {
                    return new Promise(async (res, rej) => {
                        if (aspect.localizedAspectName === 'Size') {
                            if (!approxDetails?.size) {
                                return res(null);
                            }
                            try {
                                const approxSizeLabel = _.last(approxDetails.size.split(' > '));
                                const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.ebay, category: categoryHierarchy } });
                                let sizeVectors = sizeEmbeddingsResp.data.data;
                                if (!sizeVectors || sizeVectors.length === 0) {
                                    sizeVectors = await Promise.all(
                                        aspect.aspectValues.map(size => new Promise(async (res, rej) => {
                                            try {
                                                const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size.localizedValue}`, `Item size ${size.localizedValue}`);
                                                res({ size: size.localizedValue, embedding: embedding.embeddings[0].values })
                                            } catch (e) {
                                                rej(e);
                                            }
                                        }))
                                    )
                                    axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.ebay, category: categoryHierarchy });
                                }
                                const size = sizeVectors.find(s => s.size === approxSizeLabel)
                                if (size) {
                                    return res({
                                        [aspect.localizedAspectName]: [size.size]
                                    })
                                }
                                const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxSizeLabel}`);
                                const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
                                const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                                if (index === -1) {
                                    return res({
                                        [aspect.localizedAspectName]: [null]
                                    })
                                }
                                return res({
                                    [aspect.localizedAspectName]: [sizeVectors[index].size]
                                })
                            } catch (e) {
                                return rej(e);
                            }
                        } else if (aspect.localizedAspectName === 'Size Type') {
                            const approxSizeDetails = approxDetails.size?.split(' > ');
                            let approxSizeType;
                            if (approxSizeDetails?.length > 1) {
                                approxSizeType = aspect.aspectValues.find(val => _.replace(_.lowerCase(val.localizedValue), / /g, "") === _.replace(_.lowerCase(_.lowerCase(approxSizeDetails[0]), / /g, "")))?.localizedValue;
                            }
                            if (approxSizeType) {
                                return res({
                                    [aspect.localizedAspectName]: [approxSizeType]
                                })
                            }
                        } else if (aspect.localizedAspectName === 'Brand') {
                            const brand = aspect.aspectValues.find(val => _.replace(_.lowerCase(val.localizedValue), / /g, "") === _.replace(_.lowerCase(_.lowerCase(approxDetails?.brand), / /g, "")))?.localizedValue;
                            return res({
                                [aspect.localizedAspectName]: [brand ?? approxDetails?.brand]
                            })
                        } else if (aspect.localizedAspectName === 'Color' || aspect.localizedAspectName === 'Colour') {
                            let primaryColor = aspect.aspectValues.find(val => _.replace(_.lowerCase(val.localizedValue), / /g, "")  === _.replace(_.lowerCase(_.lowerCase(approxDetails?.colors?.[0]), / /g, "")))?.localizedValue;;
                            let secondaryColor = aspect.aspectValues.find(val => _.replace(_.lowerCase(val.localizedValue), / /g, "")  === _.replace(_.lowerCase(_.lowerCase(approxDetails?.colors?.[1]), / /g, "")))?.localizedValue;
                            
                            if (!primaryColor) {
                                primaryColor = approxDetails.colors?.[0];
                            }
                            if (!secondaryColor) {
                                secondaryColor = approxDetails.colors?.[1];
                            }
                            return res({
                                [aspect.localizedAspectName]: _.uniq(_.compact([primaryColor, secondaryColor]))
                            })
                        } else if (aspect.localizedAspectName === 'Department') {
                            // Get the approx department from category name
                            const localizedValues = aspect.aspectValues.map(v => v.localizedValue);
                            const matchedValues = localizedValues.filter(val => hierarchyArray.some(h => h === val));
                            if (matchedValues?.length > 0) {
                                return res({
                                    [aspect.localizedAspectName]: [matchedValues[0]]
                                })
                            }
                        }
                        try {
                            const result = await this.generateEbayOtherDetails(aiClient, imageDatas, cachedImg, aspect.localizedAspectName, aspect.aspectValues?.length > 1000 ? [] : aspect.aspectValues, approxDetails)
                            const estimatedVal = result[_.camelCase(aspect.localizedAspectName)] ?? result[aspect.localizedAspectName]
                            const value = aspect.aspectValues?.find(val => val.localizedValue?.toLowerCase() === estimatedVal?.toLowerCase())?.localizedValue;
                            if (!value && aspect.aspectConstraint.aspectMode !== "FREE_TEXT") {
                                // Find the most suitable item in the value array
                                const vectorPromises = aspect.aspectValues.map(val => new Promise(async (res, rej) => {
                                    try {
                                        const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', val.localizedValue, val.localizedValue);
                                        res({ value: val.localizedValue, embedding: embedding.embeddings[0].values })
                                    } catch (e) {
                                        rej(e);
                                    }
                                }));
                                try {
                                    const [valueVectors, valueVector] = await Promise.all([
                                        Promise.all(vectorPromises),
                                        this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, estimatedVal)
                                    ])
                                    const dotProducts = numjs.dot(valueVectors.map(s => s.embedding), valueVector.embeddings[0].values);
                                    const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                                    if (index !== -1) {
                                        return res({
                                            [aspect.localizedAspectName]: [valueVectors[index].value]
                                        })
                                    }
                                    return res({
                                        [aspect.localizedAspectName]: [estimatedVal]
                                    })
                                } catch (e) {
                                    return res({
                                        [aspect.localizedAspectName]: [estimatedVal]
                                    })
                                }
                            } 
                            return res({
                                [aspect.localizedAspectName]: [value ?? estimatedVal]    
                            })
                        } catch (e) {
                            return res({
                                [aspect.localizedAspectName]: [null]
                            })
                        }
                    })
                })))
            }
        }
    }
    const [weightResult, dimensionResult, requiredAspectResult] = await Promise.allSettled(promises);
    let weightDetails, dimensionDetails, itemAspectsDetails = {};
    if (weightResult.status === 'fulfilled') {
        weightDetails = weightResult.value;
    }
    if (dimensionResult.status === 'fulfilled') {
        dimensionDetails = dimensionResult.value;
    }
    if (requiredAspectResult?.status === 'fulfilled') {
        requiredAspectResult.value.forEach(v => {
            if (v.status === 'fulfilled') {
                Object.entries(v.value).forEach(([key, value]) => {
                    itemAspectsDetails[key] = value;
                })
            }
        });
    }
    return { 
        category: categoryDetails,
        weight: weightDetails,
        dimension: dimensionDetails,
        itemAspects: itemAspectsDetails
    };
}

// exports.generateKidizenDetails = async (aiClient, categoryHierarchy, approxDetails, imageDatas) => {
//     const [categoryName, subCategoryName] = categoryHierarchy.split(" > ");
//     const category = kidizenCategories.find(cate => cate.title?.toLowerCase() === categoryName?.toLowerCase());
//     const categoryId = category?.id;
//     const subCategoryId = category?.subcategories?.find(subCate => subCate.title?.toLowerCase() === subCategoryName?.toLowerCase())?.id;
//     const categoryDetails = {
//         categoryName,
//         subCategoryName,
//         categoryId,
//         subCategoryId
//     }

//     const promises = [];
//     promises.push(new Promise(async (resolve) => {
//         if (category.size_groups?.length === 1 && category.size_groups[0]?.sizes?.length === 1) {
//             return resolve({
//                 id: category.size_groups[0].sizes[0]?.id,
//                 label: category.size_groups[0].sizes[0]?.title
//             })
//         }
//         if (!approxDetails?.size) {
//             return resolve(null);
//         }
//         try {
//             const approxSizeDetails = approxDetails.size.split(' > ');
//             let approxSizeLabel = _.last(approxSizeDetails);
//             if (approxSizeDetails.length > 1) {
//                 const sizeId = approxSizeDetails[0];
//                 approxSizeLabel = approxSizeDetails[1];
//                 const sizeGroup = category.size_groups.find(sG => sG.sizes.findIndex(s => s.id === sizeId) !== -1)
//                 const size = sizeGroup?.sizes.find(s => s.id === sizeId)
//                 if (size) {
//                     return resolve({
//                         id: size.id,
//                         label: size.title
//                     })
//                 }
//             }
//             const [sizeEmbeddingsResp, sizeVector] = await Promise.all([
//                 axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS_NOT_SUPPORT.kidizen, category: categoryHierarchy } }),
//                 this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxSizeLabel}`)
//             ])
//             let sizeVectors = sizeEmbeddingsResp.data.data;
//             if (!sizeVectors || sizeVectors.length === 0) {
//                 sizeVectors = await Promise.all(
//                     _.flatten(category.size_groups?.map(sGroup => {
//                         return sGroup.sizes.map(size => new Promise(async (res, rej) => {
//                             try {
//                                 const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size.title}`, `Item size ${size.title}`);
//                                 res({ size, embedding: embedding.embeddings[0].values })
//                             } catch (e) {
//                                 rej(e);
//                             }
//                         }))
//                     }))
//                 )
//                 axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS_NOT_SUPPORT.kidizen, category: categoryHierarchy });
//             }
            
//             const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
//             const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
//             if (index === -1) {
//                 return resolve(null);
//             }

//             const { size } = sizeVectors[index];
//             return resolve({
//                 id: size.id,
//                 label: size.title
//             })
//         } catch (e) {
//             return resolve(null);
//         }
//     }))

//     promises.push(new Promise(async (resolve) => {
//         try {
//             const otherDetails = await this.generateKidizenOtherDetails(aiClient, imageDatas)
//             let genderId = 2;
//             if (otherDetails?.gender?.toLowerCase() === 'boy') {
//                 genderId = 0;
//             } else if (otherDetails?.gender?.toLowerCase() === 'girl') {
//                 genderId = 1;
//             }
//             let weightValue;
//             if (otherDetails?.weight) {
//                 const weight = otherDetails?.weight
//                 const weightEstimates = [
//                     { label: "Under 4 oz.", weight: 4, value: { weight: "4", shipping: "4.45" } },
//                     { label: "Under 8 oz.", weight: 8, value: { weight: "8", shipping: "4.85" } },
//                     { label: "Under 12 oz.", weight: 12, value: { weight: "12", shipping: "5.85" } },
//                     { label: "Under 16 oz.", weight: 16, value: { weight: "16", shipping: "6.85" } },
//                     { label: "Under 5 lbs.", weight: 80, value: { weight: "80", shipping: "8.95" } },
//                     { label: "Under 10 lbs.", weight: 160, value: { weight: "160", shipping: "11.95" } },
//                     { label: "Under 20 lbs.", weight: 320, value: { weight: "320", shipping: "14.95" } },
//                     { label: "Flat Rate Envelope (Padded, approx. 12x9)", weight: 1000, value: { weight: "1000", shipping: "9.50" } }
//                 ]
//                 weightValue = _.head(weightEstimates.filter(wE => weight <= wE.weight))?.value;
//             }
//             resolve({
//                 gender: genderId,
//                 weight: weightValue
//             })
//         } catch (e) {
//             resolve({
//                 gender: null,
//                 weight: null
//             });
//         }
//     }))
    
//     const results = await Promise.allSettled(promises);
//     let sizeDetails, otherDetails;
//     if (results[0].status === 'fulfilled') {
//         sizeDetails = results[0].value;
//     }
//     if (results[1].status === 'fulfilled') {
//         otherDetails = results[1].value;
//     }

//     return {
//         category: categoryDetails,
//         size: sizeDetails,
//         brand: approxDetails?.brand,
//         ...otherDetails,
//     }
// }

exports.generateGrailedDetails = async (aiClient, categoryHierarchy, area, approxDetails, imageDatas, cachedImg) => {
    const [departmentName, categoryName, subCategoryName] = categoryHierarchy.split(" > ");
    const groupedByDepartment = _.groupBy(Object.values(grailedCategories.categories), 'department');
    const departmentId = departmentName?.toLowerCase();
    const category = groupedByDepartment[departmentId]?.find(category => category.name?.toLowerCase() === categoryName?.toLowerCase());
    const categoryId = category?.path;
    const subCategoryId = category?.subcategories?.find(subCate => subCate.name?.toLowerCase() === subCategoryName?.toLowerCase())?.path;
    const categoryDetails = {
        departmentName,
        categoryName,
        subCategoryName,
        departmentId,
        categoryId,
        subCategoryId
    }
    const promises = [];
    promises.push(new Promise(async (resolve, reject) => {
        try {
            // Generate size details
            if (departmentId === 'menswear') {
                if (grailedCategories.sizes[categoryId]?.length === 1) {
                    return resolve({
                        size: grailedCategories.sizes[categoryId][0].value?.toLowerCase()
                    })
                }
                if (!approxDetails?.size) {
                    return resolve(null)
                }
                try {
                    const approxSizeLabel = _.last(approxDetails.size.split('_'));
                    const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.grailed, category: categoryHierarchy } });
                    let sizeVectors = sizeEmbeddingsResp.data.data;
                    if (!sizeVectors || sizeVectors.length === 0) {
                        sizeVectors = await Promise.all(
                            grailedCategories.sizes[categoryId]?.map(s => new Promise(async (res, rej) => {
                                try {
                                    const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${s.value.toUpperCase()}`, `Item size ${s.value.toUpperCase()}`);
                                    res({ size: s.value?.toLowerCase(), embedding: embedding.embeddings[0].values })
                                } catch (e) {
                                    rej(e);
                                }
                            }))
                        )
                        axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors.filter(s => !!s.size), market: MARKETS.grailed, category: categoryHierarchy });
                    }
                    const size = sizeVectors.find(s => s.size.toLowerCase() === approxSizeLabel.toLowerCase())
                    
                    if (size) {
                        return resolve({
                            size: size.size
                        })
                    }
                    const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxSizeLabel}`)
                    const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
                    const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                    if (index === -1) {
                        return resolve(null);
                    }
                    return resolve({
                        size: sizeVectors[index].size
                    });
                } catch (e) {
                    return resolve(null);
                }
            } else if (departmentId === 'womenswear') {
                const categoryFName = _.head(categoryName.split(" ")).toLowerCase();
                if (grailedExactSizes[categoryFName]?.length === 1 && grailedExactSizes[categoryFName][0]?.exact_sizes?.length === 1) {
                    return resolve({ exactSize: grailedExactSizes[categoryFName][0].exact_sizes[0]?.size_id });
                }
                if (!approxDetails?.size) {
                    return resolve(null);
                }
                try {
                    const approxSizeDetails = approxDetails.size.split("_");
                    if (approxSizeDetails.length === 1) {
                        approxDetails['size'] = 'universal_' + approxDetails['size'];
                    }
                    let approxSizeLabel = _.last(approxSizeDetails);
                    let approxSizeType = _.head(grailedExactSizes[categoryFName])?.name;
                    if (approxSizeDetails.length > 1) {
                        const sizeType = approxSizeDetails[0];
                        approxSizeLabel = approxSizeDetails[1].toUpperCase();
                        approxSizeType = sizeType.toUpperCase();
                        if (sizeType === 'universal') {
                            approxSizeType = _.head(grailedExactSizes[categoryFName])?.name;
                        }
                    }
                    if (area === 'gb') {
                        area = 'uk'
                    } else {
                        area = 'us';
                    }
                    
                    const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.grailed, category: categoryHierarchy } });
                    let sizeVectors = sizeEmbeddingsResp.data.data;
                    if (!sizeVectors || sizeVectors.length === 0) {
                        sizeVectors = await Promise.all(
                            _.flatten(grailedExactSizes[categoryFName].map(sizeRegion => {
                                return sizeRegion.exact_sizes.map(exactSize => new Promise(async (res, rej) => {
                                    try {
                                        const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${sizeRegion.name} ${exactSize.display_size}`, `Item size ${sizeRegion.name} ${exactSize.display_size}`);
                                        res({ size: exactSize.size_id, embedding: embedding.embeddings[0].values })
                                    } catch (e) {
                                        rej(e);
                                    }
                                }))
                            }))
                        )
                        axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.grailed, category: categoryHierarchy });
                    }
                    let size = sizeVectors.find(s => s.size.toLowerCase() === approxDetails.size.toLowerCase());
                    if (size) {
                        return resolve({
                            exactSize: size.size
                        })
                    }
                    
                    const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${_.toUpper(area)} ${_.join(_.compact([approxSizeType.toUpperCase(), approxSizeLabel.toUpperCase()]), ' ')}`);
                    const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
                    const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                    if (index === -1) {
                        return resolve(null);
                    }
                    size = sizeVectors[index].size;
                    return resolve({ exactSize: size });
                } catch (e) {
                    console.error(e);
                    return resolve(null);
                }
            }
        } catch (e) {
            reject(e.message);
        }
    }))

    promises.push(new Promise(async (resolve, reject) => {
        try {
            // Generate brand details
            if (approxDetails.brand) {
                const params = {
                    query: approxDetails.brand,
                    "page": 0,
                    "hitsPerPage": 20,
                    "filters": `departments:${departmentId}`,
                    "facetFilters": ["marketplace:grailed"],
                }
                const url = "https://mnrwefss2q-2.algolianet.com/1/indexes/Designer_production/query?x-algolia-agent=Algolia for JavaScript (4.14.3); Browser"
                const headers = {
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
                    'x-algolia-api-key': 'bc9ee1c014521ccf312525a4ef324a16',
                    'x-algolia-application-id': 'MNRWEFSS2Q',
                    'Content-Type': 'application/json'
                }
                const resp = await axios.post(url, params, { headers })
                const { hits } = resp.data
                if (hits.length === 0) return resolve(null);
                let hit = hits.find(h => h.name?.toLowerCase() === approxDetails?.brand?.toLowerCase());
                if (!hit) {
                    hit = hits[0];
                }
                
                return resolve([
                    {
                        label: hit.name,
                        value: {
                            departments: hit.departments,
                            id: hit.id,
                            logo_url: hit.logo_url, 
                            name: hit.name,
                            slug: hit.slug
                        }
                    }, 
                    {
                        label: "",
                        value: null
                    },
                    {
                        label: "",
                        value: null
                    }
                ])
            } else {
                return resolve(null);
            }
        } catch (e) {
            return reject(e.message);
        }
    }))

    promises.push(new Promise(async (resolve, reject) => {
        try {
            if (approxDetails.colors?.length > 0) {
                const primaryColor = approxDetails.colors[0];
                // Generate color details
                const params = {
                    query: primaryColor,
                    "page": 0,
                    "hitsPerPage": 10,
                };
                const url = "https://mnrwefss2q-1.algolianet.com/1/indexes/Color_production/query?x-algolia-agent=Algolia for JavaScript (4.14.3); Browser"
                const headers = {
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
                    'x-algolia-api-key': 'bc9ee1c014521ccf312525a4ef324a16',
                    'x-algolia-application-id': 'MNRWEFSS2Q',
                    'Content-Type': 'application/json'
                }
                const resp = await axios.post(url, params, { headers })
                const { hits } = resp.data
                const index = hits?.findIndex(hit => hit.value?.toLowerCase() === primaryColor?.toLowerCase())
                if (index !== -1) {
                    resolve(primaryColor)
                } else {
                    resolve(null);
                }
            } else {
                resolve(null)
            }
        } catch (e) {
            reject(e.message);
        }
    }))

    promises.push(new Promise(async (resolve, reject) => {
        try {
            const availableCountries = GRAILED_COUNTRIES.map(g => g.name);
            const fullCountryName = await this.generateCountryOfItem(aiClient, availableCountries, imageDatas, cachedImg, approxDetails);
            resolve(GRAILED_COUNTRIES.find(c => c.name === fullCountryName)?.value);
        } catch (e) {
            reject(e.message);
        }
    }))

    promises.push(new Promise(async (resolve, reject) => {
        try {
            const conditions = [
                {
                    label: "New/Never Worn",
                    value: "is_new",
                },
                {
                    label: "Gently Used",
                    value: "is_gently_used",
                },
                {
                    label: "Used",
                    value: "is_used",
                },
                {
                    label: "Very Worn",
                    value: "is_worn",
                },
            ]
            const condLabel = await this.generateCondition(aiClient, conditions.map(c => c.label), imageDatas, cachedImg, approxDetails)
            resolve(conditions.find(c => c.label === condLabel)?.value);
        } catch (e) {
            reject(e.message);
        }
    }))

    try {
        const results = await Promise.allSettled(promises);
        let sizeDetails, brandDetails, colorDetails, countryOfOrigin, condition;
        if (results[0].status === 'fulfilled') {
            sizeDetails = results[0].value;
        }
        if (results[1].status === 'fulfilled') {
            brandDetails = results[1].value;
        }
        if (results[2].status === 'fulfilled') {
            colorDetails = results[2].value;
        }
        if (results[3].status === 'fulfilled') {
            countryOfOrigin = results[3].value;
        }
        if (results[4].status === 'fulfilled') {
            condition = results[4].value;
        }

        return {
            category: categoryDetails,
            ...sizeDetails,
            brands: brandDetails,
            color: colorDetails,
            countryOfOrigin,
            condition
        }
    } catch (e) {
        throw e;
    }
}

// exports.generateVintedDetails = async (aiClient, categoryHierarchy, area, approxDetails, imageDatas, cachedImg) => {
//     const hierarchyArray = categoryHierarchy.split(" > ");
//     let leafCategory;
//     let categoryLvl = 1;
//     let categories = vintedUSCategories;
//     if (area === 'gb') {
//         categories = vintedGBCategories;
//     }
//     while(categoryLvl <= hierarchyArray?.length) {
//         const category = categories.find(c => c.title?.toLowerCase() === hierarchyArray[categoryLvl - 1]?.toLowerCase());
//         if (!category) {
//             break;
//         }
//         if (category.catalogs.length === 0) {
//             leafCategory = category;
//             break;
//         }
//         categoryLvl ++;
//         categories = category.catalogs;
//     }
//     const categoryDetails = {
//         fullPath: hierarchyArray,
//         leafCategoryId: leafCategory?.id,
//         leafCategoryName: leafCategory?.title
//     }
//     if (!leafCategory) {
//         console.error("Vinted leaf category null", { approxDetails, area, categoryHierarchy });
//     }

//     const promises = [];
//     promises.push(new Promise(async (resolve) => {
//         // Generate size details
//         if (!leafCategory?.size_field_visibility || !approxDetails?.size) {
//             return resolve(null);
//         }
//         let sizes;
//         if (area === 'us') {
//             sizes = _.flatten(leafCategory.multiple_size_group_ids?.map(sizeGroupId => {
//                 return vintedUSSizes.find(vS => vS.id === sizeGroupId)?.sizes
//             }));
//         } else if (area === 'gb') {
//             sizes = vintedGBSizes.find(vS => vS.id === leafCategory?.size_group_id)?.sizes;
//         }
        
//         if (!sizes || sizes.length === 0) {
//             return resolve(null);
//         }
//         if (sizes.length === 1) {
//             return resolve({
//                 id: sizes[0].id,
//                 title: sizes[0].title
//             });
//         }
//         try {
//             const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS_NOT_SUPPORT.vinted, category: categoryHierarchy } });
//             let sizeVectors = sizeEmbeddingsResp.data.data;
//             if (!sizeVectors || sizeVectors.length === 0) {
//                 sizeVectors = await Promise.all(
//                     sizes.map(size => new Promise(async (res, rej) => {
//                         try {
//                             const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size.title}`, `Item size ${size.title}`);
//                             res({ size, embedding: embedding.embeddings[0].values })
//                         } catch (e) {
//                             rej(e);
//                         }
//                     }))
//                 )
//                 axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS_NOT_SUPPORT.vinted, category: categoryHierarchy });
//             }
//             const size = sizeVectors.find(s => s.size.title.toLowerCase() === approxDetails.size.toLowerCase())
//             if (size) {
//                 return resolve({
//                     id: size.size.id,
//                     title: size.size.title
//                 })
//             }
//             const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxDetails.size}`);
//             const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
//             const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data));
//             if (index === -1) {
//                 return resolve(null);
//             }
            
//             return resolve({
//                 id: sizeVectors[index].size.id,
//                 title: sizeVectors[index].size.title
//             });
//         } catch (e) {
//             return resolve(null);
//         }
//     }))

//     promises.push(new Promise(async (resolve) => {
//         // Generate brand details
//         if (leafCategory?.brand_field_visibility) {
//             const approxBrand = approxDetails?.brand;
//             if (!approxBrand) {
//                 resolve({
//                     id: 1,
//                     title: "No brand (List without brand)"
//                 });
//             } else {
//                 let vintedBrands = vintedUSBrands;
//                 if (area === 'gb') {
//                     vintedBrands = vintedGBBrands;
//                 }
//                 if (typeof approxDetails.brand !== 'string') {
//                     console.error("Vinted approx details: ", approxDetails);
//                 }
//                 const vintedBrand = vintedBrands?.find(b => b.title?.toLowerCase() === approxDetails.brand?.toLowerCase())
//                 if (vintedBrand) {
//                     resolve({
//                         id: vintedBrand?.id,
//                         title: vintedBrand?.title
//                     })
//                 } else {
//                     resolve({
//                         id: approxDetails.brand,
//                         title: approxDetails.brand
//                     })
//                 }
//             }   
//         } else {
//             resolve({
//                 id: 1,
//                 title: "No brand (List without brand)"
//             });
//         }
//     }))

//     promises.push(new Promise(async (resolve) => {
//         if (leafCategory?.color_field_visibility) {
//             if (approxDetails?.colors?.length > 0) {
//                 let vintedColors = vintedUSColors;
//                 if (area === 'gb') {
//                     vintedColors = vintedGBColors;
//                 }
//                 const primaryColor = approxDetails.colors[0];
//                 const secondaryColor = approxDetails.colors[1];
//                 if (typeof primaryColor !== 'string') {
//                     console.error("Vinted Approx details: ", approxDetails);
//                 }
//                 const primaryColorId = vintedColors.find(c => c.title?.toLowerCase() === primaryColor?.toLowerCase())?.id;
//                 const secondaryColorId = vintedColors.find(c => c.title?.toLowerCase() === secondaryColor?.toLowerCase())?.id;
//                 resolve(_.compact([primaryColorId, secondaryColorId]));
//             } else {
//                 resolve(null);
//             }
//         } else {
//             resolve(null);
//         }
//     }))

//     promises.push(new Promise(async (resolve) => {
//         try {
//             if (leafCategory?.isbn_field_visibility) {
//                 resolve(await this.generateVintedISBNDetails(aiClient, imageDatas, cachedImg));
//             } else {
//                 resolve(null);
//             }
//         } catch (e) {
//             resolve(null);
//         }
//     }));

//     promises.push(new Promise(async (resolve) => {
//         try {
//             if (leafCategory?.video_game_rating_field_visibility) {
//                 resolve(await this.generateVintedVideoGameRating(aiClient, imageDatas, cachedImg, area))
//             } else {
//                 resolve(null);
//             }
//         } catch (e) {
//             resolve(null);
//         }
//     }))

//     promises.push(new Promise(async (resolve) => {
//         try {
//             resolve(await this.generateVintedPackageSizeDetails(aiClient, imageDatas, cachedImg));
//         } catch (e) {
//             resolve(null);
//         }
//     }))

//     let sizeDetails, colorDetails, brandDetails, isbnDetails, videoGameRatingDetails, packageSizeDetails;
//     const results = await Promise.allSettled(promises);
//     if (results[0].status === 'fulfilled') {
//         sizeDetails = results[0].value;
//     }
//     if (results[1].status === 'fulfilled') {
//         brandDetails = results[1].value;
//     }
//     if (results[2].status === 'fulfilled') {
//         colorDetails = results[2].value;
//     }
//     if (results[3].status === 'fulfilled') {
//         isbnDetails = results[3].value;
//     }
//     if (results[4].status === 'fulfilled') {
//         videoGameRatingDetails = results[4].value;
//     }
//     if (results[5].status === 'fulfilled') {
//         packageSizeDetails = results[5].value;
//     }

//     return {
//         category: categoryDetails, 
//         size: sizeDetails, 
//         brand: brandDetails,
//         colors: colorDetails, 
//         isbn: isbnDetails,
//         gameRating: videoGameRatingDetails,
//         packageSize: packageSizeDetails
//     };
// }

exports.generateEtsyDetails = async (aiClient, categoryHierarchy, imageDatas, approxDetails, cachedImg) => {
    const hierarchyArray = categoryHierarchy.split(" > ");
    let categoryLvl = 1;
    let regions = etsyCategories;
    let leafCategoryName, leafCategoryId;
    while(categoryLvl <= hierarchyArray?.length) {
        const category = regions.find(r => r.data.name?.toLowerCase() === hierarchyArray[categoryLvl - 1]?.toLowerCase())
        if (!category) {
            break;
        }
        regions = category.regions;
        leafCategoryId = category.data?.id;
        leafCategoryName = category.data?.name;
        categoryLvl ++;
    }
    const categoryDetails = {
        leafCategoryId,
        leafCategoryName,
        fullPath: _.take(hierarchyArray, categoryLvl - 1)
    }

    let itemUseDetails, makeAtDetails, typeDetails, weight, dimension;
    const results = await Promise.allSettled([
        this.generateEtsyItemUseDetails(aiClient, imageDatas, cachedImg, approxDetails), 
        this.generateEtsyItemMakeAtDetails(aiClient, imageDatas, cachedImg, approxDetails), 
        this.generateEtsyTypeDetails(aiClient, imageDatas, cachedImg, approxDetails),
        this.generateWeight(aiClient, imageDatas, cachedImg, approxDetails),
        this.generateDimensions(aiClient, imageDatas, cachedImg, approxDetails)
    ]);
    if (results[0].status === 'fulfilled') {
        itemUseDetails = results[0].value;
    }
    if (results[1].status === 'fulfilled') {
        makeAtDetails = results[1].value;
    }
    if (results[2].status === 'fulfilled') {
        typeDetails = results[2].value;
    }
    if (results[3].status === 'fulfilled') {
        weight = results[3].value;
        weight = {
            weightLb: `${Math.floor(weight / 16)}`,
            weightOz: `${Math.floor(weight % 16)}`
        }
        
    }
    if (results[4].status === 'fulfilled') {
        dimension = results[4].value;
    }
    return {
        category: categoryDetails,
        itemUse: itemUseDetails,
        itemMakeAt: makeAtDetails,
        additional: {
            type: typeDetails,
            weight,
            dimension
        }
    }
}

exports.generateWhatnotOtherDetails = async (aiClient, imageDatas, cachedImg, attrName, attrValues, approxDetails) => {
    try {
        let prompt;
        if (attrValues?.length > 0) {
            if (attrValues.length === 1) {
                return {
                    [attrName]: attrValues[0]
                }
            }
            const availableList = attrValues?.map(val => `- ${val}`).join('\n');
            prompt = `
                You are an expert in product attribute classification.

                Your task is to identify the most appropriate ${attrName}${attrName === 'msrp' ? '(Manufacturer\'s Suggested Retail Price)' : ''} of the item, based on the provided product **images**, and optionally the **title** and **description**.

                ### Requirements:
                - Select **exactly one** value from the provided list of ${attrName} values.
                - The output must **exactly match one of the values**, including **spelling, casing, and formatting**.
                - Do **not guess or invent any value** that is not in the list.
                - Use visible or textual clues (e.g., tags, materials, patterns, structure) to determine the most suitable match.

                ### Value Options:
                ${availableList}

                ### Metadata:
                Title: ${approxDetails?.title ?? null}
                Description: ${approxDetails?.description ?? null}

                ### Output Format:
                {
                    "${attrName}": [EXACT MATCHING VALUE FROM LIST]
                }
            `
        } else {
            prompt = `
                You are a professional product attribute classifier.

                Your task is to identify the most appropriate ${attrName}${attrName === 'msrp' ? '(Manufacturer\'s Suggested Retail Price)' : ''} of the item based on the product **images**, and optionally the **title** and **description**.

                ### Requirements:
                - Identify the most specific and accurate ${attrName} you can based on visible details.
                - Use industry-relevant terminology (e.g., "Crew Neck", "Striped", "Cotton", "Abstract Print").
                - The value should be brief, descriptive, and suitable for e-commerce filtering or cataloging.
                - Avoid emotional, subjective, or vague language.
                - If the aspect cannot be confidently determined, return "Unknown".

                ### Metadata:
                Title: ${approxDetails?.title ?? null}
                Description: ${approxDetails?.description ?? null}

                ### Output Format:
                {
                    "${attrName}": [IDENTIFIED VALUE OR Unknown]
                }
            `
        }
        let contents;
        if (cachedImg) {
            contents = [createUserContent(prompt)]
        } else {
            contents = [createUserContent([prompt, ...imageDatas])]
        }
        const result = await aiClient.models.generateContent({
            model: GEN_AI_MODEL,
            contents,
            config: {
                ...config,
                cachedContent: cachedImg
            }
        });
        if (!result.text) return null;
        const responseText = JSON.parse(result.text.replace("```json", "").replace("```", ""));
        responseText[attrName] = _.trim(responseText[attrName], "\n");
        if (attrName === 'msrp' && responseText[attrName] === "Unknown") {
            responseText[attrName] = ""
        }
        return responseText;
    } catch (e) {
        throw e;
    }
}

exports.generateWhatnotDetails = async (aiClient, wnUserId, categoryHierarchy, approxDetails, imageDatas, cachedImg) => {
    const sql = `SELECT * FROM whatnot_categories`;
    const [categories] = await promisePool.query(sql);
    const hierarchyArray = categoryHierarchy.split(" > ");
    let leafCategoryName, leafCategoryId, parentId, canCreateListing, hazmatType;
    let categoryLvl = 1;
    while(categoryLvl <= hierarchyArray.length) {
        const category = categories.find(c => {
            if (parentId) {
                return c.categoryLevel === categoryLvl && c.parentId === parentId && c.categoryLabel?.toLowerCase() === hierarchyArray?.[categoryLvl - 1]?.toLowerCase()
            } else {
                return c.categoryLevel === categoryLvl && c.categoryLabel?.toLowerCase() === hierarchyArray?.[categoryLvl - 1]?.toLowerCase()
            }
        });
        
        if (category?.categoryId) {
            parentId = category?.categoryId;
            if (category?.leafCategory) {
                leafCategoryId = category?.categoryId;
                leafCategoryName = hierarchyArray?.[categoryLvl - 1];
                canCreateListing = category?.canCreateListing;
                hazmatType = category?.hazmatType
                break;
            }
            categoryLvl ++;
            continue;
        }
        break;
    }
    const categoryDetails = {
        fullPath: hierarchyArray,
        categoryId: leafCategoryId,
        categoryName: leafCategoryName,
        leafCategory: !!leafCategoryId,
        canCreateListing,
        hazmatType
    }
    const promises = [];
    if (leafCategoryId && wnUserId) {
        const sessionId = uuidv4();
        const viewId = uuidv4() + "_forYou";
        promises.push(new Promise(async (resolve) => {
            try {
                const [weight, profiles] = await Promise.all([
                    this.generateWeight(aiClient, imageDatas, cachedImg, approxDetails),
                    whatnotAPIs.getWhatnotShippingProfile(wnUserId, sessionId, viewId, leafCategoryId)
                ]);
                if (!weight || !profiles?.length) {
                    return resolve(null);
                }
                const profile = profiles.find(p => {
                    const weightInOunce = p.weightAmount * (p.weightScale === "POUND" ? 16 : 1);
                    return parseFloat(weight) <= weightInOunce;
                })
                resolve(profile)
            } catch (e) {
                resolve(null);
            }
        }))
        const attrs = await whatnotAPIs.getWhatnotProductAttributes(wnUserId, leafCategoryId, sessionId, viewId);
        if (attrs?.length > 0) {
            promises.push(Promise.allSettled(attrs.filter(a => a.label !== "Condition").map(attr => {
                return new Promise(async (res, rej) => {
                    if (attr.label === 'Size') {
                        if (!approxDetails?.size) {
                            return res(null);
                        }
                        try {
                            const sizeEmbeddingsResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + '/getSizeEmbeddings', { params: { market: MARKETS.whatnot, category: categoryHierarchy } });
                            let sizeVectors = sizeEmbeddingsResp.data.data;
                            if (!sizeVectors || sizeVectors.length === 0) {
                                sizeVectors = await Promise.all(
                                    attr.displayRules?.popular_choices?.map(size => new Promise(async (res, rej) => {
                                        try {
                                            const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', `Item size ${size}`, `Item size ${size}`);
                                            res({ size: size, embedding: embedding.embeddings[0].values })
                                        } catch (e) {
                                            rej(e);
                                        }
                                    }))
                                )
                                axios.post(process.env.CROSSLISTING_AUTH_URL + '/addSizeEmbeddings', { embeddings: sizeVectors, market: MARKETS.whatnot, category: categoryHierarchy });
                            }
                            const size = sizeVectors.find(s => s.size === approxDetails.size);
                            if (size) {
                                return res({
                                    [attr.id]: size.size
                                })
                            }
                            const sizeVector = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, `Item size ${approxDetails.size}`);
                            const dotProducts = numjs.dot(sizeVectors.map(s => s.embedding), sizeVector.embeddings[0].values);
                            const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                            if (index === -1) {
                                return res({
                                    [attr.id]: null
                                })
                            }
                            return res({
                                [attr.id]: sizeVectors[index].size
                            })
                        } catch (e) {
                            return rej(e);
                        }
                    } else if (attr.label === 'Brand' && !!approxDetails?.brand) {
                        return res({
                            [attr.id]: approxDetails?.brand
                        })
                    } else if ((attr.label === 'Color' || attr.label === 'Colorway') && !!approxDetails?.colors?.length) {
                        return res({
                            [attr.id]: approxDetails?.colors[0]
                        })
                    }
                    try {
                        const result = await this.generateWhatnotOtherDetails(aiClient, imageDatas, cachedImg, _.camelCase(attr.label), attr.valueType === 'ENUM' ? attr.validationRules?.enum : [], approxDetails);
                        let estimatedVal = result[_.camelCase(attr.label)] ?? result[attr.label]
                        if (Array.isArray(estimatedVal)) {
                            estimatedVal = estimatedVal[0];
                        }
                        if (estimatedVal?.toLowerCase() === "null") {
                            estimatedVal = ""
                        }
                        const value = attr.validationRules?.enum?.find(val => val?.toLowerCase() === estimatedVal?.toLowerCase());
                        if (!value && attr.validationRules?.enum?.length > 0 && attr.valueType === "ENUM") {
                            // Find the most suitable item in the value array
                            const vectorPromises = attr.validationRules?.enum?.map(val => new Promise(async (res, rej) => {
                                try {
                                    const embedding = await this.generateEmbeddingVector(aiClient, "RETRIEVAL_DOCUMENT", 'model', val, val);
                                    res({ value: val, embedding: embedding.embeddings[0].values })
                                } catch (e) {
                                    rej(e);
                                }
                            }));
                            try {
                                const [valueVectors, valueVector] = await Promise.all([
                                    Promise.all(vectorPromises),
                                    this.generateEmbeddingVector(aiClient, "RETRIEVAL_QUERY", 'user', null, estimatedVal)
                                ])
                                const dotProducts = numjs.dot(valueVectors.map(s => s.embedding), valueVector.embeddings[0].values);
                                const index = dotProducts.selection.data.indexOf(Math.max(...dotProducts.selection.data))
                                if (index !== -1) {
                                    return res({
                                        [attr.id]: valueVectors[index].value
                                    })
                                }
                                return res({
                                    [attr.id]: estimatedVal
                                })
                            } catch (e) {
                                return res({
                                    [attr.id]: estimatedVal
                                })
                            }
                        } 
                        return res({
                            [attr.id]: value ?? estimatedVal
                        })
                    } catch (e) {
                        return res({
                            [attr.id]: null
                        })
                    }
                })
            })))
        }
    }
    const [shippingProfileResult, attrResults] = await Promise.allSettled(promises);
    let shippingProfile, attrDetails = {};
    if (shippingProfileResult?.status === 'fulfilled') {
        shippingProfile = shippingProfileResult.value;
    }
    if (attrResults?.status === 'fulfilled') {
        attrResults.value.forEach(v => {
            if (v.status === 'fulfilled') {
                Object.entries(v.value).forEach(([key, value]) => {
                    attrDetails[key] = value;
                })
            }
        });
    }
    return {
        category: categoryDetails,
        shippingProfile,
        attributes: attrDetails
    }
}

exports.generateEmbeddingVector = async (aiClient, taskType, role, title, content) => {
    let retryCount = 0;
    while (true) {
        try {
            return await aiClient.models.embedContent({
                model: "gemini-embedding-001",
                config: {
                    taskType,
                    title,
                    // outputDimensionality: 768
                },
                contents: {
                    role,
                    parts: [{ text: content }]
                }
            })
        } catch (e) {
            if (retryCount > 2) {
                throw e;
            }
            retryCount ++;
        }
    }
}