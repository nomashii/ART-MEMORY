// ============================================================
// ART MEMORY Supabase移行スクリプト（移行・第2段階）
//
// 既定は dry-run（読み取り専用）です。data/*.json と uploads/ を
// 読んで、件数と関連付けの整合性を検証し、日本語レポートを出します。
// JSONや画像を変更・削除することはありません。
//
//   node scripts/migrate-to-supabase.js            … dry-run（既定）
//   node scripts/migrate-to-supabase.js --apply    … Supabaseへ投入
//
// --apply のときだけ、.env の SUPABASE_URL /
// SUPABASE_SERVICE_ROLE_KEY を使って REST 経由で upsert します
// （外部パッケージは使わず Node 標準の fetch のみ）。
// キーはログに出しません。チャットやGitHubにも貼らないでください。
//
// 方針（設計メモ・supabase-setup.sql と一致）:
//   - 既存UUIDをそのまま使う（関連付け・お気に入り・コメントが生きる）
//   - 作品番号は artworks.seq（identity列）で安定させる。
//     seq は明示指定できないため、作品はJSON配列の順に1件ずつ
//     投入して番号を再現する。既に投入済みの作品がある場合は
//     順序を照合し、JSONの並びと食い違えば投入を中止する
//   - 画像は非公開バケット artwork-images の
//     artworks/<作品UUID>.<拡張子> へアップロードし、
//     image_path にそのパスを設定する
//   - upsert のみ行い、Supabase側の行は削除しない
//     （JSONから消えた行が残る場合は照合レポートで知らせる）
// ============================================================

const fs = require('node:fs/promises');
const path = require('node:path');

const BUCKET = 'artwork-images';
const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_CONTENT_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp'
};

// data/ のファイル名（data-store.js と同じ）
const DATA_FILES = {
    artworks: 'artworks.json',
    relatedWorks: 'relatedWorks.json',
    characters: 'characters.json',
    tags: 'tags.json',
    favorites: 'favorites.json',
    comments: 'comments.json'
};

// ---------- 小さなヘルパー ----------

const isNonEmptyString = (value) =>
    typeof value === 'string' && value.trim() !== '';

const asIdString = (value) =>
    (typeof value === 'string' || typeof value === 'number')
        ? String(value)
        : null;

// createdAt があれば検証し、無ければ undefined（DB側の既定値に任せる）
const checkCreatedAt = (item, label, issues) => {
    if (item.createdAt === undefined || item.createdAt === null) {
        issues.warnings.push(
            `${label}: createdAt が無いため、移行時刻が登録日時になります`);
        return undefined;
    }
    if (typeof item.createdAt !== 'string' ||
        Number.isNaN(Date.parse(item.createdAt))) {
        issues.errors.push(
            `${label}: createdAt「${item.createdAt}」が日時として読めません`);
        return undefined;
    }
    return new Date(item.createdAt).toISOString();
};

const checkAliases = (item, label, issues) => {
    if (item.aliases === undefined || item.aliases === null) return [];
    if (!Array.isArray(item.aliases) ||
        item.aliases.some(alias => typeof alias !== 'string')) {
        issues.errors.push(`${label}: aliases が文字列の配列ではありません`);
        return [];
    }
    return [...item.aliases];
};

// 関連付けID配列を検証する。存在しないIDはエラー、重複は警告して1つに絞る
const checkIdList = (value, field, label, knownIds, targetLabel, issues) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
        issues.errors.push(`${label}: ${field} が配列ではありません`);
        return [];
    }
    const result = [];
    for (const raw of value) {
        const id = asIdString(raw);
        if (!id || !UUID_RE.test(id)) {
            issues.errors.push(
                `${label}: ${field} にUUIDでない値「${raw}」があります`);
            continue;
        }
        if (!knownIds.has(id)) {
            issues.errors.push(
                `${label}: ${field} の ${id} に対応する${targetLabel}がありません`);
            continue;
        }
        if (result.includes(id)) {
            issues.warnings.push(
                `${label}: ${field} に ${id} が重複しているため1件に絞ります`);
            continue;
        }
        result.push(id);
    }
    return result;
};

// id必須・UUID形式・重複を検証し、使える id の集合を返す
const checkIds = (items, label, issues) => {
    const ids = new Set();
    items.forEach((item, index) => {
        const where = `${label}[${index + 1}件目]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            issues.errors.push(`${where}: オブジェクトではありません`);
            return;
        }
        if (!isNonEmptyString(item.id)) {
            issues.errors.push(`${where}: id がありません`);
            return;
        }
        if (!UUID_RE.test(item.id)) {
            issues.errors.push(
                `${where}: id「${item.id}」がUUID形式ではありません`);
            return;
        }
        if (ids.has(item.id)) {
            issues.errors.push(`${where}: id ${item.id} が重複しています`);
            return;
        }
        ids.add(item.id);
    });
    return ids;
};

// ---------- 読み込み ----------

const loadJsonArray = async (filePath, label, issues) => {
    let content;
    try {
        content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            issues.errors.push(
                `${label}: ファイルがありません（${filePath}）`);
            return [];
        }
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch {
        issues.errors.push(`${label}: JSONとして読めません（${filePath}）`);
        return [];
    }
    if (!Array.isArray(parsed)) {
        issues.errors.push(`${label}: JSONが一覧（配列）ではありません`);
        return [];
    }
    return parsed;
};

const loadSourceData = async (baseDir) => {
    const issues = { errors: [], warnings: [] };
    const data = {};
    for (const [key, fileName] of Object.entries(DATA_FILES)) {
        data[key] = await loadJsonArray(
            path.join(baseDir, 'data', fileName), fileName, issues);
    }
    const uploadsDir = path.join(baseDir, 'uploads');
    let uploadNames = [];
    try {
        const entries = await fs.readdir(uploadsDir, { withFileTypes: true });
        uploadNames = entries.filter(e => e.isFile()).map(e => e.name);
    } catch (error) {
        if (error.code === 'ENOENT') {
            issues.warnings.push(
                `uploads/ フォルダがありません（${uploadsDir}）`);
        } else {
            throw error;
        }
    }
    return { data, uploadNames, uploadsDir, issues };
};

// ---------- 検証と投入計画（plan）の作成 ----------
// plan は「Supabaseへ入れる行」の一覧。dry-runでも --apply でも同じ
// plan を使うので、レポートの件数がそのまま投入件数になる。

const buildPlan = async (baseDir) => {
    const { data, uploadNames, uploadsDir, issues } =
        await loadSourceData(baseDir);

    const artworkIds = checkIds(data.artworks, 'artworks.json', issues);
    const relatedWorkIds =
        checkIds(data.relatedWorks, 'relatedWorks.json', issues);
    const characterIds = checkIds(data.characters, 'characters.json', issues);
    const tagIds = checkIds(data.tags, 'tags.json', issues);
    checkIds(data.comments, 'comments.json', issues);

    // 元ネタ・キャラクター・タグ（マスタ）
    const relatedWorkRows = [];
    for (const item of data.relatedWorks) {
        if (!relatedWorkIds.has(item.id)) continue;
        const label = `元ネタ「${item.name ?? item.id}」`;
        if (!isNonEmptyString(item.name)) {
            issues.errors.push(`${label}: name がありません`);
            continue;
        }
        const row = {
            id: item.id,
            name: item.name,
            aliases: checkAliases(item, label, issues)
        };
        const createdAt = checkCreatedAt(item, label, issues);
        if (createdAt) row.created_at = createdAt;
        relatedWorkRows.push(row);
    }

    const characterRows = [];
    const characterRelatedWorkRows = [];
    for (const item of data.characters) {
        if (!characterIds.has(item.id)) continue;
        const label = `キャラクター「${item.name ?? item.id}」`;
        if (!isNonEmptyString(item.name)) {
            issues.errors.push(`${label}: name がありません`);
            continue;
        }
        const row = {
            id: item.id,
            name: item.name,
            aliases: checkAliases(item, label, issues)
        };
        const createdAt = checkCreatedAt(item, label, issues);
        if (createdAt) row.created_at = createdAt;
        characterRows.push(row);
        for (const relatedWorkId of checkIdList(
            item.relatedWorkIds, 'relatedWorkIds', label,
            relatedWorkIds, '元ネタ', issues)) {
            characterRelatedWorkRows.push({
                character_id: item.id,
                related_work_id: relatedWorkId
            });
        }
    }

    const tagRows = [];
    const tagNames = new Map();
    for (const item of data.tags) {
        if (!tagIds.has(item.id)) continue;
        const label = `タグ「${item.name ?? item.id}」`;
        if (!isNonEmptyString(item.name)) {
            issues.errors.push(`${label}: name がありません`);
            continue;
        }
        if (tagNames.has(item.name)) {
            issues.warnings.push(
                `${label}: 同じ名前のタグが複数あります（そのまま移行します）`);
        }
        tagNames.set(item.name, item.id);
        const row = { id: item.id, name: item.name };
        const createdAt = checkCreatedAt(item, label, issues);
        if (createdAt) row.created_at = createdAt;
        tagRows.push(row);
    }

    // 作品と画像。配列順＝作品番号の順序なので順番を保つ
    const uploadNameSet = new Set(uploadNames);
    const referencedImages = new Map(); // ファイル名 -> 作品タイトル一覧
    const artworkRows = [];
    const artworkRelatedWorkRows = [];
    const artworkCharacterRows = [];
    const artworkTagRows = [];
    const imageUploads = []; // { artworkId, sourcePath, storagePath, bytes }
    let artworksWithoutImage = 0;
    let missingImages = 0;

    for (const [index, item] of data.artworks.entries()) {
        if (!artworkIds.has(item.id)) continue;
        const label = `作品${index + 1}番「${item.title ?? item.id}」`;
        if (!isNonEmptyString(item.title)) {
            issues.errors.push(`${label}: title がありません`);
            continue;
        }
        if (!isNonEmptyString(item.author)) {
            issues.errors.push(`${label}: author がありません`);
            continue;
        }

        let imagePath = null;
        if (item.imageFile === undefined || item.imageFile === null ||
            item.imageFile === '') {
            artworksWithoutImage += 1;
        } else if (typeof item.imageFile !== 'string' ||
            item.imageFile !== path.basename(item.imageFile)) {
            issues.errors.push(
                `${label}: imageFile「${item.imageFile}」がファイル名の形ではありません`);
            missingImages += 1;
        } else if (!uploadNameSet.has(item.imageFile)) {
            issues.errors.push(
                `${label}: 画像ファイル uploads/${item.imageFile} がありません`);
            missingImages += 1;
        } else {
            const ext = path.extname(item.imageFile).toLowerCase();
            if (!IMAGE_CONTENT_TYPES[ext]) {
                issues.warnings.push(
                    `${label}: 画像の拡張子「${ext || '(なし)'}」は想定外です（そのまま移行します）`);
            }
            const sourcePath = path.join(uploadsDir, item.imageFile);
            const stat = await fs.stat(sourcePath);
            if (stat.size === 0) {
                issues.warnings.push(
                    `${label}: 画像ファイル uploads/${item.imageFile} が0バイトです`);
            }
            imagePath = `artworks/${item.id}${ext}`;
            imageUploads.push({
                artworkId: item.id,
                sourcePath,
                storagePath: imagePath,
                contentType: IMAGE_CONTENT_TYPES[ext] ||
                    'application/octet-stream',
                bytes: stat.size
            });
            const titles = referencedImages.get(item.imageFile) || [];
            titles.push(item.title);
            referencedImages.set(item.imageFile, titles);
        }

        const row = {
            id: item.id,
            title: item.title,
            author: item.author,
            registered_by: isNonEmptyString(item.registeredBy)
                ? item.registeredBy : null,
            registered_by_id: asIdString(item.registeredById),
            description: typeof item.description === 'string'
                ? item.description : null,
            image_path: imagePath
        };
        const createdAt = checkCreatedAt(item, label, issues);
        if (createdAt) row.created_at = createdAt;
        artworkRows.push(row);

        for (const relatedWorkId of checkIdList(
            item.relatedWorkIds, 'relatedWorkIds', label,
            relatedWorkIds, '元ネタ', issues)) {
            artworkRelatedWorkRows.push({
                artwork_id: item.id, related_work_id: relatedWorkId
            });
        }
        for (const characterId of checkIdList(
            item.characterIds, 'characterIds', label,
            characterIds, 'キャラクター', issues)) {
            artworkCharacterRows.push({
                artwork_id: item.id, character_id: characterId
            });
        }
        for (const tagId of checkIdList(
            item.tagIds, 'tagIds', label, tagIds, 'タグ', issues)) {
            artworkTagRows.push({ artwork_id: item.id, tag_id: tagId });
        }
    }

    for (const [fileName, titles] of referencedImages) {
        if (titles.length > 1) {
            issues.warnings.push(
                `画像 uploads/${fileName} を${titles.length}作品（${titles.join('、')}）が共有しています。` +
                '移行後は作品ごとにコピーされます');
        }
    }
    const orphanImages =
        uploadNames.filter(name => !referencedImages.has(name));
    for (const name of orphanImages) {
        issues.warnings.push(
            `画像 uploads/${name} はどの作品からも参照されていません（孤立画像。移行対象外です）`);
    }

    // お気に入り
    const favoriteRows = [];
    const favoriteKeys = new Set();
    data.favorites.forEach((item, index) => {
        const label = `favorites.json[${index + 1}件目]`;
        if (!item || typeof item !== 'object') {
            issues.errors.push(`${label}: オブジェクトではありません`);
            return;
        }
        const userId = asIdString(item.userId);
        const artworkId = asIdString(item.artworkId);
        if (!isNonEmptyString(userId)) {
            issues.errors.push(`${label}: userId がありません`);
            return;
        }
        if (!artworkId || !artworkIds.has(artworkId)) {
            issues.errors.push(
                `${label}: artworkId「${item.artworkId}」に対応する作品がありません`);
            return;
        }
        const key = `${userId}\n${artworkId}`;
        if (favoriteKeys.has(key)) {
            issues.warnings.push(`${label}: 同じお気に入りが重複しています`);
            return;
        }
        favoriteKeys.add(key);
        favoriteRows.push({ user_id: userId, artwork_id: artworkId });
    });

    // コメント
    const commentRows = [];
    for (const item of data.comments) {
        if (!item || !UUID_RE.test(item.id || '')) continue;
        const label = `コメント（${item.id}）`;
        const artworkId = asIdString(item.artworkId);
        const userId = asIdString(item.userId);
        if (!artworkId || !artworkIds.has(artworkId)) {
            issues.errors.push(
                `${label}: artworkId「${item.artworkId}」に対応する作品がありません`);
            continue;
        }
        if (!isNonEmptyString(userId)) {
            issues.errors.push(`${label}: userId がありません`);
            continue;
        }
        if (!isNonEmptyString(item.comment)) {
            issues.errors.push(`${label}: comment がありません`);
            continue;
        }
        const row = {
            id: item.id,
            artwork_id: artworkId,
            user_id: userId,
            user_name: isNonEmptyString(item.userName) ? item.userName : null,
            body: item.comment
        };
        const createdAt = checkCreatedAt(item, label, issues);
        if (createdAt) row.created_at = createdAt;
        commentRows.push(row);
    }

    const counts = {
        artworks: artworkRows.length,
        relatedWorks: relatedWorkRows.length,
        characters: characterRows.length,
        tags: tagRows.length,
        artworkRelatedWorks: artworkRelatedWorkRows.length,
        artworkCharacters: artworkCharacterRows.length,
        artworkTags: artworkTagRows.length,
        characterRelatedWorks: characterRelatedWorkRows.length,
        favorites: favoriteRows.length,
        comments: commentRows.length,
        imagesToUpload: imageUploads.length,
        imageBytes: imageUploads.reduce((sum, u) => sum + u.bytes, 0),
        artworksWithoutImage,
        missingImages,
        orphanImages: orphanImages.length,
        uploadFiles: uploadNames.length
    };

    return {
        issues,
        counts,
        tables: {
            related_works: relatedWorkRows,
            characters: characterRows,
            tags: tagRows,
            artworks: artworkRows, // 配列順＝作品番号順
            artwork_related_works: artworkRelatedWorkRows,
            artwork_characters: artworkCharacterRows,
            artwork_tags: artworkTagRows,
            character_related_works: characterRelatedWorkRows,
            favorites: favoriteRows,
            comments: commentRows
        },
        imageUploads
    };
};

// ---------- レポート ----------

const formatBytes = (bytes) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const buildReport = (plan, mode) => {
    const c = plan.counts;
    const lines = [
        '========================================',
        'ART MEMORY Supabase移行レポート',
        mode === 'apply'
            ? 'モード: --apply（Supabaseへ投入します）'
            : 'モード: dry-run（読み取り専用。何も変更しません）',
        '========================================',
        '',
        '【件数】',
        `  作品 artworks:                 ${c.artworks} 件`,
        `  元ネタ related_works:          ${c.relatedWorks} 件`,
        `  キャラクター characters:       ${c.characters} 件`,
        `  タグ tags:                     ${c.tags} 件`,
        `  作品↔元ネタ:                   ${c.artworkRelatedWorks} 件`,
        `  作品↔キャラクター:             ${c.artworkCharacters} 件`,
        `  作品↔タグ:                     ${c.artworkTags} 件`,
        `  キャラクター↔元ネタ:           ${c.characterRelatedWorks} 件`,
        `  お気に入り favorites:          ${c.favorites} 件`,
        `  コメント comments:             ${c.comments} 件`,
        `  画像アップロード予定:          ${c.imagesToUpload} 件` +
            `（合計 ${formatBytes(c.imageBytes)}）`,
        `  画像なし作品:                  ${c.artworksWithoutImage} 件`,
        `  画像ファイル欠落:              ${c.missingImages} 件`,
        `  孤立画像（移行対象外）:        ${c.orphanImages} 件` +
            ` / uploads内 ${c.uploadFiles} 件`,
        ''
    ];
    if (plan.issues.errors.length > 0) {
        lines.push(`【エラー ${plan.issues.errors.length}件】` +
            'このままでは --apply できません');
        for (const error of plan.issues.errors) lines.push(`  ✗ ${error}`);
        lines.push('');
    }
    if (plan.issues.warnings.length > 0) {
        lines.push(`【警告 ${plan.issues.warnings.length}件】` +
            '移行はできますが、内容を確認してください');
        for (const warning of plan.issues.warnings) {
            lines.push(`  ! ${warning}`);
        }
        lines.push('');
    }
    if (plan.issues.errors.length === 0) {
        lines.push('エラーはありません。' +
            (mode === 'apply'
                ? 'この内容で投入します。'
                : '--apply を付けるとこの内容で投入します。'));
    }
    return lines.join('\n');
};

// ---------- .env 読み込み（値はログに出さない） ----------

const parseEnvText = (text) => {
    const env = {};
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq === -1) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        env[key] = value;
    }
    return env;
};

// SUPABASE_URL は https://〇〇.supabase.co の形が正しい。
// ダッシュボードの Data API のURL（末尾に /rest/v1 が付いた形）を
// そのまま貼ってしまうと、リクエスト先が .../rest/v1/rest/v1/... に
// なって HTTP 404（PGRST125）になるため、末尾の /rest/v1 や / を
// 取り除いてから使う。
const SUPABASE_URL_HINT =
    'SUPABASE_URL は https://〇〇.supabase.co の形にしてください' +
    '（末尾に /rest/v1 が付いた Data API のURLではありません）';

const normalizeSupabaseUrl = (rawUrl) => {
    let url = (rawUrl || '').trim().replace(/\/+$/, '');
    // /rest/v1 以降が付いていたら、そこから後ろを取り除く
    // （/auth/v1・/storage/v1 の形で貼られた場合も同様）
    url = url.replace(/\/(rest|auth|storage)\/v1(\/.*)?$/, '');
    return url.replace(/\/+$/, '');
};

const loadSupabaseConfig = async (baseDir) => {
    let fileEnv = {};
    try {
        fileEnv = parseEnvText(
            await fs.readFile(path.join(baseDir, '.env'), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const url = normalizeSupabaseUrl(
        process.env.SUPABASE_URL || fileEnv.SUPABASE_URL || '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY ||
        fileEnv.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!url || !serviceRoleKey) {
        throw new Error(
            '.env に SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY が必要です。' +
            'SUPABASE_SETUP.md の手順で追記してください。' +
            `${SUPABASE_URL_HINT}。` +
            '（キーはチャットやGitHubに貼らないでください）');
    }
    if (!/^https:\/\//.test(url)) {
        throw new Error(
            `SUPABASE_URL は https:// で始まるURLにしてください。${SUPABASE_URL_HINT}`);
    }
    return { url, serviceRoleKey };
};

// ---------- Supabase REST（--apply のときだけ使う） ----------

const createSupabaseClient = (config, fetchImpl = fetch) => {
    config = { ...config, url: normalizeSupabaseUrl(config.url) };
    const headers = {
        apikey: config.serviceRoleKey,
        Authorization: `Bearer ${config.serviceRoleKey}`
    };
    const request = async (method, urlPath, options = {}) => {
        const response = await fetchImpl(`${config.url}${urlPath}`, {
            method,
            headers: { ...headers, ...(options.headers || {}) },
            body: options.body
        });
        const text = await response.text();
        if (!response.ok) {
            // レスポンス本文は出すが、キー等の秘密情報は含めない
            throw new Error(
                `Supabaseへの${method} ${urlPath} が失敗しました` +
                `（HTTP ${response.status}）: ${text.slice(0, 500)}` +
                `\n.env の ${SUPABASE_URL_HINT}。` +
                '設定が合っているか確認してください');
        }
        return { status: response.status, headers: response.headers, text };
    };

    return {
        // upsert（既存UUIDがあれば更新、無ければ追加）
        upsert: async (table, rows, onConflict) => {
            if (rows.length === 0) return;
            await request(
                'POST',
                `/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`,
                {
                    headers: {
                        'Content-Type': 'application/json',
                        Prefer: 'resolution=merge-duplicates,return=minimal'
                    },
                    body: JSON.stringify(rows)
                });
        },
        // 既存作品の id と seq を取得（順序照合用）
        fetchArtworkOrder: async () => {
            const { text } = await request(
                'GET', '/rest/v1/artworks?select=id,seq&order=seq.asc');
            return JSON.parse(text);
        },
        // テーブルの件数（照合用）
        fetchCount: async (table) => {
            const { headers: resHeaders, text } = await request(
                'GET', `/rest/v1/${table}?select=*&limit=0`,
                { headers: { Prefer: 'count=exact' } });
            const range = resHeaders.get('content-range') || '';
            const total = Number(range.split('/')[1]);
            if (Number.isNaN(total)) {
                throw new Error(
                    `${table} の件数を取得できませんでした: ${text.slice(0, 200)}`);
            }
            return total;
        },
        // 画像アップロード（同じパスがあれば上書き）
        uploadImage: async (storagePath, bytes, contentType) => {
            await request(
                'POST',
                `/storage/v1/object/${BUCKET}/${storagePath}`,
                {
                    headers: {
                        'Content-Type': contentType,
                        'x-upsert': 'true'
                    },
                    body: bytes
                });
        }
    };
};

// 投入済み作品の並びがJSONの並びと食い違っていないか確認する。
// seq は後から直せない（identity列）ため、食い違う場合は中止する。
const checkExistingArtworkOrder = (plan, existing) => {
    const jsonOrder = plan.tables.artworks.map(row => row.id);
    const existingIds = new Set(existing.map(row => row.id));
    const expectedRelativeOrder =
        jsonOrder.filter(id => existingIds.has(id));
    const actualRelativeOrder =
        existing.map(row => row.id).filter(id => jsonOrder.includes(id));
    const unknownExisting =
        existing.filter(row => !jsonOrder.includes(row.id));
    const orderMatches = expectedRelativeOrder.length ===
        actualRelativeOrder.length &&
        expectedRelativeOrder.every((id, i) => id === actualRelativeOrder[i]);
    return { orderMatches, unknownExisting, existingIds };
};

const applyPlan = async (plan, client, log = console.log) => {
    // 1. 既存作品の順序照合（作品番号がずれる投入を防ぐ）
    const existing = await client.fetchArtworkOrder();
    const { orderMatches, unknownExisting, existingIds } =
        checkExistingArtworkOrder(plan, existing);
    if (!orderMatches) {
        throw new Error(
            'Supabase側の作品の並び（seq）がJSONの並びと食い違っています。' +
            '作品番号がずれてしまうため投入を中止しました。' +
            '対処はREADMEの「要判断点」を確認してください');
    }
    if (unknownExisting.length > 0) {
        log(`注意: Supabase側にJSONに無い作品が${unknownExisting.length}件` +
            'あります。削除はしません（照合レポートにも出ます）');
    }

    // 2. 画像を先にアップロードする（失敗したらDBは未変更のまま止まる）
    for (const upload of plan.imageUploads) {
        const bytes = await fs.readFile(upload.sourcePath);
        await client.uploadImage(
            upload.storagePath, bytes, upload.contentType);
    }
    log(`画像 ${plan.imageUploads.length}件をアップロードしました`);

    // 3. マスタ（元ネタ・キャラクター・タグ）
    await client.upsert('related_works', plan.tables.related_works, 'id');
    await client.upsert('characters', plan.tables.characters, 'id');
    await client.upsert('tags', plan.tables.tags, 'id');
    log('元ネタ・キャラクター・タグを投入しました');

    // 4. 作品。新規分はJSON配列順に1件ずつ入れて seq＝作品番号を再現し、
    //    投入済み分はまとめて更新する（seq は変わらない）
    const newArtworks =
        plan.tables.artworks.filter(row => !existingIds.has(row.id));
    const existingArtworks =
        plan.tables.artworks.filter(row => existingIds.has(row.id));
    for (const row of newArtworks) {
        await client.upsert('artworks', [row], 'id');
    }
    await client.upsert('artworks', existingArtworks, 'id');
    log(`作品を投入しました（新規 ${newArtworks.length}件 / ` +
        `更新 ${existingArtworks.length}件）`);

    // 5. 関連付け・お気に入り・コメント
    await client.upsert('artwork_related_works',
        plan.tables.artwork_related_works, 'artwork_id,related_work_id');
    await client.upsert('artwork_characters',
        plan.tables.artwork_characters, 'artwork_id,character_id');
    await client.upsert('artwork_tags',
        plan.tables.artwork_tags, 'artwork_id,tag_id');
    await client.upsert('character_related_works',
        plan.tables.character_related_works, 'character_id,related_work_id');
    await client.upsert('favorites',
        plan.tables.favorites, 'user_id,artwork_id');
    await client.upsert('comments', plan.tables.comments, 'id');
    log('関連付け・お気に入り・コメントを投入しました');

    // 6. 件数照合（Supabase側がJSONより多い場合は削除していない分）
    const expected = {
        artworks: plan.tables.artworks.length,
        related_works: plan.tables.related_works.length,
        characters: plan.tables.characters.length,
        tags: plan.tables.tags.length,
        artwork_related_works: plan.tables.artwork_related_works.length,
        artwork_characters: plan.tables.artwork_characters.length,
        artwork_tags: plan.tables.artwork_tags.length,
        character_related_works: plan.tables.character_related_works.length,
        favorites: plan.tables.favorites.length,
        comments: plan.tables.comments.length
    };
    const lines = ['', '【投入後の件数照合】'];
    let allMatch = true;
    for (const [table, expectedCount] of Object.entries(expected)) {
        const actual = await client.fetchCount(table);
        const mark = actual === expectedCount ? '✓' : '!';
        if (actual !== expectedCount) allMatch = false;
        lines.push(`  ${mark} ${table}: JSON ${expectedCount}件 / ` +
            `Supabase ${actual}件` +
            (actual > expectedCount
                ? '（JSONに無い行が残っています。削除はしていません）'
                : actual < expectedCount ? '（不足しています）' : ''));
    }
    // 作品番号の最終確認
    const after = await client.fetchArtworkOrder();
    const jsonOrder = plan.tables.artworks.map(row => row.id);
    const afterOrder = after.map(row => row.id)
        .filter(id => jsonOrder.includes(id));
    const seqOk = jsonOrder.every((id, i) => id === afterOrder[i]);
    lines.push(seqOk
        ? '  ✓ 作品の並び（seq）がJSONの並びと一致しています'
        : '  ! 作品の並び（seq）がJSONの並びと一致していません');
    if (!seqOk) allMatch = false;
    log(lines.join('\n'));
    return { allMatch };
};

// ---------- メイン ----------

const parseArgs = (argv) => {
    const args = { apply: false, baseDir: process.cwd(), reportPath: null };
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--apply') args.apply = true;
        else if (argv[i] === '--base') args.baseDir = path.resolve(argv[++i]);
        else if (argv[i] === '--report') {
            args.reportPath = path.resolve(argv[++i]);
        } else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
        else throw new Error(`知らない引数です: ${argv[i]}`);
    }
    return args;
};

const USAGE = [
    '使い方:',
    '  node scripts/migrate-to-supabase.js [--base <Botフォルダ>]',
    '      dry-run（既定・読み取り専用）。件数と整合性を検証して',
    '      レポートを出します。何も変更しません。',
    '  node scripts/migrate-to-supabase.js --apply',
    '      .env の SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY を使って',
    '      Supabaseへ投入し、件数照合レポートを出します。',
    '  --report <ファイル>  レポートをファイルにも保存します。'
].join('\n');

const main = async (argv = process.argv.slice(2)) => {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(USAGE);
        return 0;
    }
    const plan = await buildPlan(args.baseDir);
    const report = buildReport(plan, args.apply ? 'apply' : 'dry-run');
    console.log(report);
    if (args.reportPath) {
        await fs.writeFile(args.reportPath, `${report}\n`, 'utf8');
        console.log(`レポートを保存しました: ${args.reportPath}`);
    }
    if (plan.issues.errors.length > 0) {
        console.error(
            '\nエラーがあるため、ここで止めます。' +
            'JSONや画像は変更していません。' +
            'エラーの内容を確認して、どうするか決めてください。');
        return 1;
    }
    if (!args.apply) {
        console.log(
            '\ndry-runのため、Supabaseへは接続していません。' +
            '投入するときは --apply を付けて実行してください。');
        return 0;
    }
    const config = await loadSupabaseConfig(args.baseDir);
    const client = createSupabaseClient(config);
    const { allMatch } = await applyPlan(plan, client);
    console.log(allMatch
        ? '\n移行が完了しました。件数も一致しています。'
        : '\n投入は終わりましたが、件数照合で差があります。上のレポートを確認してください。');
    return allMatch ? 0 : 1;
};

if (require.main === module) {
    main()
        .then(code => { process.exitCode = code; })
        .catch(error => {
            console.error(`\n失敗しました: ${error.message}`);
            process.exitCode = 1;
        });
}

module.exports = {
    buildPlan,
    buildReport,
    parseEnvText,
    normalizeSupabaseUrl,
    loadSupabaseConfig,
    createSupabaseClient,
    checkExistingArtworkOrder,
    applyPlan,
    main
};
