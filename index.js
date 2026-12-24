require('dotenv').config();

const {
    Client,
    GatewayIntentBits,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags
} = require('discord.js');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// 応答処理などで例外が漏れた場合も、ターミナルに詳細を残す
// （Discord側に「問題が発生しました」とだけ出て原因が分からない事態を防ぐ）
process.on('uncaughtException', (error) => {
    // botを落とさず、ターミナルに詳細を残す
    console.error('予期しないエラーが発生しました:', error);
});

process.on('unhandledRejection', (error) => {
    console.error('未処理のエラーが発生しました:', error);
    if (error && error.rawError) {
        console.error(JSON.stringify(error.rawError, null, 2));
    }
});

// データアクセス層（Supabase移行・第1段階で分離。現在はJSON方式）
const {
    DATA_FILE,
    RELATED_WORKS_FILE,
    CHARACTERS_FILE,
    UPLOAD_DIR,
    FAVORITES_FILE,
    COMMENTS_FILE,
    TAGS_FILE,
    readJsonText,
    saveJsonFile,
    backupAllDataFiles
} = require('./data-store').createDataStore(__dirname);

// AI雑談（Gemini）。キーは .env の GEMINI_API_KEY、モデルは
// 任意で GEMINI_MODEL。未設定・失敗時は null が返り、従来の
// 「聞き取れませんでした」＋メニューボタン案内に戻る。
const {
    createShinoAiChat,
    resolveContextSettings
} = require('./shino-ai');
const shinoAiChat = createShinoAiChat();

// AI雑談の文脈として、呼びかけ直前の会話を数件だけ読む。
// .env の SHINO_CONTEXT_ENABLED=false / SHINO_CONTEXT_MESSAGES=0 で
// いつでもOFFにでき、その場合は従来通り呼びかけ本文だけを送る。
// 取得に失敗しても空配列を返し、AI雑談自体は従来通り続ける。
// 画像そのものは送らず、画像だけの投稿はその旨だけを文脈に残す。
const fetchRecentContextMessages = async (message) => {
    const settings = resolveContextSettings(process.env);

    if (!settings.enabled ||
        !message.channel ||
        !message.channel.messages ||
        typeof message.channel.messages.fetch !== 'function') {
        return [];
    }

    try {
        const fetched = await message.channel.messages.fetch({
            limit: settings.limit,
            before: message.id
        });
        const recent = [...fetched.values()]
            .filter(entry => entry && !entry.system)
            // 他のBotの発言は文脈にしない（志乃自身の返答は残す）
            .filter(entry => !entry.author.bot ||
                entry.author.id === message.client.user.id)
            .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
            .map(entry => {
                const isShino =
                    entry.author.id === message.client.user.id;
                const name = isShino
                    ? '志乃'
                    : (entry.member && entry.member.displayName) ||
                        entry.author.displayName ||
                        entry.author.username;
                const text = String(entry.content || '').trim() ||
                    (entry.attachments && entry.attachments.size > 0
                        ? '（画像を投稿）'
                        : '');

                return { name: name, text: text };
            })
            .filter(entry => entry.text);

        return recent;
    } catch (error) {
        // 文脈が読めなくても、呼びかけ本文だけで従来通り答える
        return [];
    }
};


// メッセージ・ボタン操作を1つずつ順番に処理し、
// 同時操作で読み込み→保存が競合して変更が消えるのを防ぐ
// （3人グループ向けのため、順番待ちでも体感はほぼ変わらない）
let operationQueue = Promise.resolve();
const enqueueOperation = (operation) => {
    const task = operationQueue.catch(() => {}).then(operation);
    operationQueue = task;
    return task;
};


// 登録途中のユーザーを管理
const registrations = new Map();
const titleEdits = new Map();
const descriptionEdits = new Map();
const authorEdits = new Map();
const characterRegistrations = new Map();
const characterDetailSelections = new Map();
const characterArtworkSelections = new Map();
const characterRenameSelections = new Map();
const characterAliasAddSelections = new Map();
const characterAliasRemoveSelections = new Map();
const characterDeleteSelections = new Map();
const characterDeleteConfirmations = new Map();
const artworkCharacterAddSelections = new Map();
const artworkCharacterRemoveSelections = new Map();
const tagRegistrationConfirmations = new Map();
const artworkTagSelections = new Map();
const artworkTagConfirmations = new Map();
const tagRenameConfirmations = new Map();
const tagDeleteConfirmations = new Map();

// 候補選択・確認ボタンの待機情報（直感的UI改善・第3段階）
// ボタンを押すと、対応する文字返信（番号・「削除する」など）を
// 送った場合とまったく同じ処理を通る。文字返信も従来通り使える。
const pendingChoiceButtons = new Map();
const CHOICE_BUTTON_TTL_MS = 15 * 60 * 1000;

// 選択肢ボタン付きの返信ペイロードを作る。
// choices: [{ label, answer, style? }] answer は文字返信として
// 処理される文字列。guardMap を渡すと、その待機状態が
// 変わった後の古いボタンは無効になる（二重実行・誤爆防止）。
const createChoicePayload = (userId, content, choices, guardMap) => {
    const token = randomUUID().replace(/-/g, '');
    const limited = choices.slice(0, 25);

    pendingChoiceButtons.set(token, {
        userId: userId,
        answers: limited.map(choice => choice.answer),
        guardMap: guardMap || null,
        guardValue: guardMap ? guardMap.get(userId) : null,
        expiresAt: Date.now() + CHOICE_BUTTON_TTL_MS
    });

    const rows = [];
    for (let i = 0; i < limited.length; i += 5) {
        rows.push(new ActionRowBuilder().addComponents(
            limited.slice(i, i + 5).map((choice, offset) =>
                new ButtonBuilder()
                    .setCustomId(`choice_${token}_${i + offset}`)
                    .setLabel(String(choice.label).slice(0, 80))
                    .setStyle(choice.style || ButtonStyle.Primary)
            )
        ));
    }

    return {
        content: content +
            '\n\n下のボタンでも、文字の返信でも大丈夫ですよ。',
        components: rows
    };
};

// 候補一覧（番号選択）用の選択肢を作る
const candidateChoices = (labels) => [
    ...labels.map((label, index) => ({
        label: `${index + 1}. ${label}`,
        answer: String(index + 1)
    })),
    {
        label: 'キャンセル',
        answer: 'キャンセル',
        style: ButtonStyle.Secondary
    }
];

// 候補一覧の表示文からボタン用ラベルを取り出す
const candidateLabels = (candidates) => candidates.map(text => {
    const lines = String(text).split('\n')
        .map(line => line.trim()).filter(Boolean);
    const head = (lines[0] || '')
        .replace(/^\d+\.\s*/, '').replace(/\*\*/g, '');
    return lines[1] ? `${head}（${lines[1]}）` : head;
});

// 確認（実行／キャンセル）用の選択肢を作る
const confirmationChoices = (executeLabel, answer, danger) => [
    {
        label: executeLabel,
        answer: answer,
        style: danger ? ButtonStyle.Danger : ButtonStyle.Success
    },
    {
        label: 'キャンセル',
        answer: 'キャンセル',
        style: ButtonStyle.Secondary
    }
];

// 名前の表記揺れを整える
const normalizeName = (name) => {
    return name
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
};

// ===== 受信メッセージの認識（言い回しの揺れと誤爆防止） =====
// 方針:
// - 呼びかけは文頭、または「、」などの直後の文中・文末の
//   「しの／シノ／志乃／琴真志乃」
//   （敬称「ちゃん／さん／様」等があってもなくてもよい）＋区切り、
//   またはbotへのメンションを必須にする。区切りは「、」のほか
//   「〜」「～」「ー」「―」「！」などの伸ばし・記号も受け付ける
//   （例：「しの～、元気～？」「志乃―、何歳なのー？」）。
//   「みたらしの、…」のような語中一致や、呼びかけのない通常会話、
//   「しのさんは優しいね」のような志乃についての会話文には反応しない。
// - 命令部分は、引用符の外側だけを正規化して判定する。
//   「だして→出して」「見せてください→見せて」のような
//   語尾・助詞・丁寧形・かな表記の揺れを吸収する。
//   引用符内の名前（作品名・タグ名など）は一切書き換えない。

// 呼びかけの直後に区切りなしで続いても命令とみなす語の先頭。
// 「しのメニューだして」のような言い方を受け付けるためのもの。
// 「しのは…」「しのの…」のような会話文はここに当てはまらない。
const SHINO_COMMAND_STARTERS =
    'メニュー|めにゅー|ヘルプ|へるぷ|作品|タグ|たぐ|キャラクター|' +
    'きゃらくたー|キャラ|きゃら|元ネタ|げんねた|作者|さくしゃ|' +
    'ランダム|らんだむ|バックアップ|ばっくあっぷ|アーカイブ|' +
    'あーかいぶ|登録|とうろく|お気に入り|おきにいり|できること|' +
    '何ができる|なにができる|使い方|おはよう|おやすみ|こんにちは|' +
    'こんばんは|ありがとう|お疲れ|おつかれ|お菓子|目を|何歳|正体|' +
    '覚えて|疲れた|寂しい|さみしい|絵が下手|好きなもの|昔の話';

// 伸ばし記号の揺れ（長音・波ダッシュ・横棒など）。
// 「しの～」「志乃―」「しのー」のどれでも呼びかけとして扱う。
const SHINO_ELONGATION = '[ー―—–－~〜～]';

// 名前の後ろに付いてもよい敬称（「しのちゃーん」のような
// 伸ばし入りの言い方も含む）。敬称がなくても呼びかけになる。
const SHINO_HONORIFIC =
    '(?:ちゃん|チャン|ちゃ' + SHINO_ELONGATION + '+ん|' +
    'さん|サン|さ' + SHINO_ELONGATION + '+ん|' +
    '様|さま|先生|くん|君|殿|どの|たん)';

// 呼びかけと命令部分の区切り。「、」だけでなく伸ばし記号や
// 「！」「…」なども区切りとして受け付ける。
const SHINO_CALL_SEPARATOR =
    '[、,，!！?？:：;；~〜～…‥・･.。\\s　\\-ー―—–－]+';

// 文頭の呼びかけを取り除いた命令部分を返す。呼びかけがなければ null。
// botUserId を渡すと、そのbotへのメンションも呼びかけとして扱う
// （他人のメンションでは反応しない）。
// 敬称の有無にかかわらず、名前の直後は区切り・文末・命令語の
// 直結のどれかであることを必須にする。そのため
// 「しのさんは優しいね」のような会話文では反応しない。
const extractShinoCommand = (content, botUserId) => {
    const text = String(content || '');

    if (botUserId) {
        const mentionPattern = new RegExp(
            '^\\s*(?:(?:ねえ|ねぇ|あのね|あの|ちょっと|すみません|' +
            'ごめんなさい|ごめん)[、,\\s　]*)?<@!?' +
            String(botUserId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
            '>' + SHINO_ELONGATION + '*' +
            '(?:' + SHINO_HONORIFIC + SHINO_ELONGATION + '*' +
            '(?:' + SHINO_CALL_SEPARATOR + '|$|' +
            '(?=' + SHINO_COMMAND_STARTERS + '))|' +
            SHINO_CALL_SEPARATOR + '|$|' +
            '(?=' + SHINO_COMMAND_STARTERS + '))'
        );
        const mentionMatch = text.match(mentionPattern);

        if (mentionMatch) {
            return text.slice(mentionMatch[0].length).trim();
        }
    }

    const callPattern = new RegExp(
        '^\\s*(?:(?:ねえ|ねぇ|あのね|あの|ちょっと|すみません|' +
        'ごめんなさい|ごめん)[、,\\s　]*)?' +
        '(?:琴真[\\s　]*志乃|ことま[\\s　]*しの|コトマ[\\s　]*シノ|' +
        '志乃|シノ|しの)' + SHINO_ELONGATION + '*' +
        '(?:' + SHINO_HONORIFIC + SHINO_ELONGATION + '*' +
        '(?:' + SHINO_CALL_SEPARATOR + '|$|' +
        '(?=' + SHINO_COMMAND_STARTERS + '))|' +
        SHINO_CALL_SEPARATOR + '|$|' +
        '(?=' + SHINO_COMMAND_STARTERS + '))'
    );
    const match = text.match(callPattern);

    if (match) {
        return text.slice(match[0].length).trim();
    }

    // 文中・文末の呼びかけ（例：「今日は暑いね、しの？」
    // 「おはよう、しのちゃん」「メニュー出して、しの」
    // 「聞いて、しの、メニュー出して」）。
    // 「、」「。」「！」「？」などの直後に名前があり、その直後が
    // 区切り・文末・命令語の直結のどれかである場合だけ呼びかけと
    // みなす。そのため「今日、しのさんは優しいね」
    // 「昨日、しのと話した」のような志乃についての会話文や、
    // 「みたらしの、…」のような語中一致では反応しない。
    // 呼びかけを取り除き、前後の本文をつないで命令部分とする。
    const trailingPattern = new RegExp(
        '[、,，。．.!！?？…‥][\\s　]*' +
        '(?:琴真[\\s　]*志乃|ことま[\\s　]*しの|コトマ[\\s　]*シノ|' +
        '志乃|シノ|しの)' + SHINO_ELONGATION + '*' +
        '(?:' + SHINO_HONORIFIC + SHINO_ELONGATION + '*)?' +
        '(?:(' + SHINO_CALL_SEPARATOR + ')|$|' +
        '(?=' + SHINO_COMMAND_STARTERS + '))'
    );
    const trailingMatch = text.match(trailingPattern);

    if (!trailingMatch) {
        return null;
    }

    const before = text.slice(0, trailingMatch.index).trim();
    const after = text
        .slice(trailingMatch.index + trailingMatch[0].length)
        .trim();

    if (!before && !after) {
        return '';
    }

    if (after) {
        // 「聞いて、しの、メニュー出して」のように呼びかけの後ろが
        // 命令語で始まる場合は、後ろを命令部分として優先する。
        if (new RegExp('^(?:' + SHINO_COMMAND_STARTERS + ')')
            .test(after)) {
            return after;
        }
        return before ? before + ' ' + after : after;
    }

    // 「元気、しの？」のように疑問符が呼びかけの後ろにある場合は、
    // 疑問の形を保って本文に付ける。
    const separator = trailingMatch[1] || '';
    return /[?？]/.test(separator) && !/[?？]$/.test(before)
        ? before + '？'
        : before;
};

// 命令部分（引用符の外側）の表記揺れを、判定しやすい形にそろえる
const normalizeCommandSegment = (segment) => {
    // 全角の記号と、半角カナだけをそろえる。
    // 作品名などに含まれる全角数字・全角英字は書き換えない。
    let text = /[\uFF61-\uFF9F]/.test(segment)
        ? segment.normalize('NFKC')
        : segment
            .replace(/！/g, '!')
            .replace(/？/g, '?')
            .replace(/，/g, ',')
            .replace(/：/g, ':')
            .replace(/；/g, ';')
            .replace(/　/g, ' ');

    // 「５番」のような全角数字の番号指定だけ半角にそろえる
    text = text.replace(
        /[０-９]+(?=\s*番)/g,
        (digits) => digits.replace(/[０-９]/g, (digit) =>
            String.fromCharCode(digit.charCodeAt(0) - 0xFEE0))
    );

    // かな表記・長音の揺れを、既存の判定語にそろえる
    const kanaVariants = [
        [/めにゅー|めにゅう|メニュ-/g, 'メニュー'],
        [/へるぷ/g, 'ヘルプ'],
        [/らんだむ/g, 'ランダム'],
        [/ばっくあっぷ/g, 'バックアップ'],
        [/あーかいぶ/g, 'アーカイブ'],
        [/おきにいり/g, 'お気に入り'],
        [/きゃらくたー/g, 'キャラクター'],
        [/きゃら/g, 'キャラ'],
        [/げんねた/g, '元ネタ'],
        [/べつめい/g, '別名'],
        [/さくひん/g, '作品'],
        [/さくしゃ/g, '作者'],
        [/いちらん/g, '一覧'],
        [/しょうさい/g, '詳細'],
        [/しょうかいぶん/g, '紹介文'],
        [/せつめい/g, '説明'],
        [/たぐ/g, 'タグ'],
        [/なまえ/g, '名前'],
        [/だして/g, '出して'],
        [/みせて/g, '見せて'],
        [/おしえて/g, '教えて'],
        [/ひょうじして/g, '表示して'],
        [/さがして/g, '探して'],
        [/けして/g, '消して'],
        [/つけて/g, '付けて'],
        [/はずして/g, '外して'],
        [/とりのぞいて/g, '取り除いて'],
        [/へんこうして/g, '変更して'],
        [/かえて/g, '変えて'],
        [/とうろくして/g, '登録して'],
        [/ついかして/g, '追加して'],
        [/さくじょして/g, '削除して'],
        [/かいじょして/g, '解除して'],
        [/かんれんづけ/g, '関連付け'],
        [/かんれん付け/g, '関連付け'],
        [/ひらいて/g, '開いて'],
        [/あけて/g, '開けて']
    ];

    for (const [pattern, replacement] of kanaVariants) {
        text = text.replace(pattern, replacement);
    }

    // 丁寧形・依頼の語尾をそろえる
    // 「見せてください／見せてちょうだい／見せてほしい／
    //   見せてくれる？／見せてね」→「見せて」
    text = text.replace(
        /(て|で)(?:ください|下さい|ちょうだい|頂戴|ほしい|欲しい|くれる|くれない|もらえる|もらえない|お願いします|お願い|ね|よ)(?=[!！?？。．.\s]|$)/g,
        '$1'
    );

    // 「メニューお願い／メニューください」のような言い方
    text = text.replace(
        /(?:お願いします|お願い|ください|下さい|ちょうだい|頂戴)(?=[!！?？。．.\s]|$)/g,
        ''
    );

    return text;
};

// 引用符内の名前は書き換えず、外側だけを正規化する
const normalizeCommandText = (text) =>
    String(text || '')
        .split(/([「『“"].*?[」』”"])/g)
        .map((part) =>
            /^[「『“"]/.test(part) ? part : normalizeCommandSegment(part)
        )
        .join('');

// 一覧系の命令かどうか。
// 「作品一覧を見せて」「作品一覧だして」「作品一覧！」は受け付けるが、
// 「作品一覧がすごい」のような感想文では開かないよう、
// キーワードの後ろは依頼表現か文末だけに限る。
const isListRequest = (textWithoutQuotedNames, keywordPattern) =>
    new RegExp(
        '(?:' + keywordPattern + ')' +
        '(?:を|は|が)?\\s*' +
        '(?:見せて|教えて|出して|表示して|開いて|開けて|' +
        'ほしい|欲しい|知りたい|見たい)?' +
        '(?:[、,。\\s]*(?:ありがとう|お願いします|お願い))?' +
        '[!！?？。．.\\s]*$'
    ).test(textWithoutQuotedNames.trim());

// 作品登録の開始の言い方（画像に添えた文章の判定でも使う）
const REGISTRATION_START_PATTERN =
    /^(?:新しい|この)?\s*(?:作品|画像|絵|イラスト)?\s*を?\s*(?:登録して|登録したい|登録を始めて|登録始めて|登録)[!！?？。．.\s]*$/;

// 候補選択の番号入力を読み取る（全角数字「１」なども受け付ける）
const parseSelectionNumber = (answer) => {
    const normalizedAnswer = answer.normalize('NFKC').trim();

    if (!/^\d+$/.test(normalizedAnswer)) {
        return null;
    }

    return Number(normalizedAnswer);
};

// 元ネタ一覧を読み込む
const loadRelatedWorks = async () => {
    try {
        const data = await readJsonText(RELATED_WORKS_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

// 元ネタ一覧を保存する
const saveRelatedWorks = async (relatedWorks) => {
    await fs.mkdir(path.dirname(RELATED_WORKS_FILE), {
        recursive: true
    });

    await saveJsonFile(RELATED_WORKS_FILE, relatedWorks);
};

// キャラクター一覧を読み込む
const loadCharacters = async () => {
    try {
        const data = await readJsonText(CHARACTERS_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

// キャラクター一覧を保存する
const saveCharacters = async (characters) => {
    await fs.mkdir(path.dirname(CHARACTERS_FILE), {
        recursive: true
    });

    await saveJsonFile(CHARACTERS_FILE, characters);
};

// タグ一覧を読み込む（ファイルが無い初回は空一覧）
const loadTags = async () => {
    try {
        const data = await readJsonText(TAGS_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

// タグ一覧を保存する
const saveTags = async (tags) => {
    await fs.mkdir(path.dirname(TAGS_FILE), {
        recursive: true
    });

    await saveJsonFile(TAGS_FILE, tags);
};

// タグの表記揺れ比較用に、カタカナをひらがなに寄せる
const normalizeTagForSimilarity = (name) => {
    return normalizeName(name).replace(/[ァ-ヶ]/g, (char) =>
        String.fromCharCode(char.charCodeAt(0) - 0x60)
    );
};

// 登録済みのタグを名前から検索する（正規化後の完全一致）
const findTags = async (name) => {
    const tags = await loadTags();
    const normalizedInput = normalizeName(name);

    return tags.filter(tag =>
        normalizeName(tag.name) === normalizedInput
    );
};

// 似たタグを探す（部分一致・カタカナ/ひらがなの揺れ）。
// タグに別名は持たせないため、登録時の候補提示に使う。
const findSimilarTags = async (name) => {
    const tags = await loadTags();
    const normalizedInput = normalizeTagForSimilarity(name);

    if (!normalizedInput) {
        return [];
    }

    return tags.filter(tag => {
        const normalizedTag = normalizeTagForSimilarity(tag.name);

        if (normalizedTag === normalizedInput) {
            return false;
        }

        return normalizedTag.includes(normalizedInput) ||
            normalizedInput.includes(normalizedTag);
    });
};

// タグを部分一致で検索する
const searchTags = async (name) => {
    const tags = await loadTags();
    const normalizedInput = normalizeTagForSimilarity(name);

    if (!normalizedInput) {
        return [];
    }

    return tags.filter(tag =>
        normalizeTagForSimilarity(tag.name).includes(normalizedInput)
    );
};

// 新しいタグを登録する
const createTag = async (name) => {
    const normalizedName = normalizeName(name);

    if (!normalizedName) {
        throw new Error('タグ名が空です。');
    }

    const matches = await findTags(name);

    if (matches.length > 0) {
        return {
            created: false,
            matches: matches
        };
    }

    const tags = await loadTags();

    const newTag = {
        id: randomUUID(),
        name: name
            .normalize('NFKC')
            .trim()
            .replace(/\s+/g, ' '),
        createdAt: new Date().toISOString()
    };

    tags.push(newTag);

    await saveTags(tags);

    return {
        created: true,
        tag: newTag
    };
};

// タグ一覧を取得する
const getTagList = async () => {
    const tags = await loadTags();

    return tags.sort((a, b) =>
        a.name.localeCompare(b.name, 'ja')
    );
};

// タグの登録数を取得する
const getTagCount = async () => {
    const tags = await loadTags();

    return tags.length;
};

// IDからタグを取得する
const getTagById = async (tagId) => {
    const tags = await loadTags();

    return tags.find(tag => tag.id === tagId) || null;
};

// 作品に付いているタグを取得する
// tagIds が無い既存作品データは、タグなしとして扱う
const getTagsByArtwork = async (artwork) => {
    const tags = await loadTags();
    const tagIds = artwork.tagIds || [];

    return tagIds
        .map(tagId => tags.find(tag => tag.id === tagId))
        .filter(tag => tag);
};

// 作品に関連付けられた元ネタを取得する
// relatedWorkIds が無い既存作品データは、元ネタなしとして扱う
const getArtworkRelatedWorks = async (artwork) => {
    const relatedWorks = await loadRelatedWorks();
    const relatedWorkIds = artwork.relatedWorkIds || [];

    return relatedWorkIds
        .map(id => relatedWorks.find(item => item.id === id))
        .filter(item => item);
};

// 作品に関連付けられたキャラクターを取得する
// characterIds が無い既存作品データは、キャラクターなしとして扱う
const getArtworkCharacters = async (artwork) => {
    const characters = await loadCharacters();
    const characterIds = artwork.characterIds || [];

    return characterIds
        .map(id => characters.find(item => item.id === id))
        .filter(item => item);
};

// 作品にタグを追加する
const addTagToArtwork = async (artworkId, tagId) => {
    const tag = await getTagById(tagId);

    if (!tag) {
        throw new Error('タグが見つかりません。');
    }

    const artworks = await loadArtworks();
    const artwork = artworks.find(item => item.id === artworkId);

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    artwork.tagIds = artwork.tagIds || [];

    if (artwork.tagIds.includes(tagId)) {
        return { added: false, artwork: artwork, tag: tag };
    }

    artwork.tagIds.push(tagId);

    await saveJsonFile(DATA_FILE, artworks);

    return { added: true, artwork: artwork, tag: tag };
};

// 作品からタグを外す
const removeTagFromArtwork = async (artworkId, tagId) => {
    const tag = await getTagById(tagId);

    if (!tag) {
        throw new Error('タグが見つかりません。');
    }

    const artworks = await loadArtworks();
    const artwork = artworks.find(item => item.id === artworkId);

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    artwork.tagIds = artwork.tagIds || [];

    const index = artwork.tagIds.indexOf(tagId);

    if (index === -1) {
        return { removed: false, artwork: artwork, tag: tag };
    }

    artwork.tagIds.splice(index, 1);

    await saveJsonFile(DATA_FILE, artworks);

    return { removed: true, artwork: artwork, tag: tag };
};


// 指定したタグがすべて付いている作品を取得する
// 複数タグ指定時は、両方付いた作品だけに絞る
const getArtworksByTagIds = async (tagIds) => {
    const artworks = await loadArtworks();

    return artworks.filter(artwork =>
        tagIds.every(tagId =>
            (artwork.tagIds || []).includes(tagId)
        )
    );
};

// タグの名前を変更する
// IDは変わらないため、作品側の tagIds の関連付けはそのまま維持される
const renameTag = async (tagId, newName) => {
    const tags = await loadTags();
    const tag = tags.find(item => item.id === tagId);

    if (!tag) {
        throw new Error('タグが見つかりません。');
    }

    const cleanedName = newName
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ');

    if (!cleanedName) {
        throw new Error('タグ名が空です。');
    }

    if (normalizeName(tag.name) === normalizeName(cleanedName)) {
        return { renamed: false, reason: 'same', tag: tag };
    }

    const duplicate = tags.find(item =>
        item.id !== tagId &&
        normalizeName(item.name) === normalizeName(cleanedName)
    );

    if (duplicate) {
        return {
            renamed: false,
            reason: 'duplicate',
            tag: tag,
            duplicate: duplicate
        };
    }

    const oldName = tag.name;
    tag.name = cleanedName;

    await saveTags(tags);

    const artworks = await getArtworksByTagIds([tagId]);

    return {
        renamed: true,
        tag: tag,
        oldName: oldName,
        usageCount: artworks.length
    };
};

// タグを削除する
// 作品側の tagIds からもIDを取り除き、孤立したIDを残さない。
// タグは分類ラベルで作品自体は消えないため、
// 使用中でも確認の上で削除できる形にする。
const deleteTag = async (tagId) => {
    const tags = await loadTags();
    const tag = tags.find(item => item.id === tagId);

    if (!tag) {
        throw new Error('タグが見つかりません。');
    }

    const artworks = await loadArtworks();
    let removedCount = 0;

    for (const artwork of artworks) {
        if ((artwork.tagIds || []).includes(tagId)) {
            artwork.tagIds = artwork.tagIds.filter(
                id => id !== tagId
            );
            removedCount++;
        }
    }

    if (removedCount > 0) {
        await saveJsonFile(DATA_FILE, artworks);
    }

    await saveTags(tags.filter(item => item.id !== tagId));

    return { deleted: true, tag: tag, removedCount: removedCount };
};

// タグ名変更を実行し、結果の表示文を作る
const executeTagRename = async (tag, newName) => {
    const result = await renameTag(tag.id, newName);

    if (!result.renamed && result.reason === 'same') {
        return `「${tag.name}」は既にその名前です。`;
    }

    if (!result.renamed && result.reason === 'duplicate') {
        return (
            `「${newName}」というタグは既に登録されています。\n` +
            '同じ名前のタグが2つできないよう、変更を中止しました。'
        );
    }

    return (
        'タグの名前を変更しました。\n\n' +
        `変更前：${result.oldName}\n` +
        `変更後：${result.tag.name}\n\n` +
        `このタグが付いた作品（${result.usageCount}件）との` +
        '関連付けは、そのまま維持されていますよ。'
    );
};

// タグ削除の確認待ちをセットし、確認文を返す
const requestTagDeleteConfirmation = async (userId, tag) => {
    const artworks = await getArtworksByTagIds([tag.id]);

    tagDeleteConfirmations.set(userId, {
        id: tag.id,
        name: tag.name
    });

    return createChoicePayload(userId,
        'このタグを削除しますか？\n' +
        '削除すると元に戻せません。\n\n' +
        `🏷️ 名前：${tag.name}\n` +
        `使用中の作品数：${artworks.length}件\n\n` +
        (artworks.length > 0
            ? '削除すると、それらの作品からもこのタグが外れます。' +
              '作品自体は消えませんよ。\n\n'
            : '') +
        '削除する場合は「削除する」と送ってくださいね。\n' +
        '（やめる場合は「キャンセル」と送ってください）',
        confirmationChoices('🗑️ 削除する', '削除する', true),
        tagDeleteConfirmations
    );
};

// タグ削除を実行し、結果の表示文を作る
const executeTagDelete = async (tag) => {
    const result = await deleteTag(tag.id);

    return (
        'タグを削除しました。\n\n' +
        `🏷️ 削除した名前：${result.tag.name}\n` +
        `🆔 登録ID：${result.tag.id}` +
        (result.removedCount > 0
            ? `\n\n${result.removedCount}件の作品からも` +
              'このタグを外しました。'
            : '')
    );
};

// タグ別作品一覧の表示文を作る
const formatTagArtworksMessage = (tags, artworks) => {
    const tagNames = tags.map(tag => tag.name).join('」「');

    if (artworks.length === 0) {
        return (
            `タグ「${tagNames}」が付いた作品はまだありません。\n` +
            '作品にタグを追加すると、ここに表示されますよ。'
        );
    }

    const artworkList = artworks
        .slice(0, 10)
        .map((artwork, index) =>
            `${index + 1}. **${artwork.title}**\n` +
            `   作者：${artwork.author || '不明'}`
        )
        .join('\n\n');

    return (
        `🏷️ **タグ「${tagNames}」の作品一覧**\n\n` +
        `登録作品数：${artworks.length}件\n\n` +
        artworkList +
        (artworks.length > 10
            ? '\n\n※作品は先頭10件を表示しています。'
            : '')
    );
};

// 登録済みの元ネタを名前・別名から検索する
const findRelatedWorks = async (name) => {
    const relatedWorks = await loadRelatedWorks();
    const normalizedInput = normalizeName(name);

    return relatedWorks.filter(relatedWork => {
        const names = [
            relatedWork.name,
            ...(relatedWork.aliases || [])
        ];

        return names.some(
            savedName => normalizeName(savedName) === normalizedInput
        );
    });
};

// 登録済みのキャラクターを名前・別名から検索する
const findCharacters = async (name) => {
    const characters = await loadCharacters();
    const normalizedInput = normalizeName(name);

    return characters.filter(character => {
        const names = [
            character.name,
            ...(character.aliases || [])
        ];

        return names.some(
            savedName => normalizeName(savedName) === normalizedInput
        );
    });
};

// 新しい元ネタを登録する
const createRelatedWork = async (name) => {
    const normalizedName = normalizeName(name);

    if (!normalizedName) {
        throw new Error('元ネタ名が空です。');
    }

    const matches = await findRelatedWorks(name);

    if (matches.length > 0) {
        return {
            created: false,
            matches: matches
        };
    }

    const relatedWorks = await loadRelatedWorks();

    const newRelatedWork = {
        id: randomUUID(),
        name: name.trim().normalize('NFKC').replace(/\s+/g, ' '),
        aliases: [],
        createdAt: new Date().toISOString()
    };

    relatedWorks.push(newRelatedWork);

    await saveRelatedWorks(relatedWorks);

    return {
        created: true,
        relatedWork: newRelatedWork
    };
};

// 新しいキャラクターを登録する
const createCharacter = async (name, relatedWorkIds = []) => {
    const normalizedName = normalizeName(name);

    if (!normalizedName) {
        throw new Error('キャラクター名が空です。');
    }

    // 関連付ける元ネタが実在するか確認
    const relatedWorks = await loadRelatedWorks();

    for (const relatedWorkId of relatedWorkIds) {
        const exists = relatedWorks.some(
            relatedWork => relatedWork.id === relatedWorkId
        );

        if (!exists) {
            throw new Error('関連付ける元ネタが見つかりません。');
        }
    }

    // 同名・同別名のキャラクターを検索
    const matches = await findCharacters(name);

    // 既存キャラクターと元ネタが重複していないか確認
    const conflictingMatches = matches.filter(character => {
        const existingIds = character.relatedWorkIds || [];

        // 元ネタが未指定なら安全のため登録を保留
        if (relatedWorkIds.length === 0 || existingIds.length === 0) {
            return true;
        }

        return relatedWorkIds.some(
            id => existingIds.includes(id)
        );
    });

    if (conflictingMatches.length > 0) {
        return {
            created: false,
            matches: conflictingMatches
        };
    }

    const characters = await loadCharacters();

    const newCharacter = {
        id: randomUUID(),
        name: name
            .normalize('NFKC')
            .trim()
            .replace(/\s+/g, ' '),
        aliases: [],
        relatedWorkIds: [...relatedWorkIds],
        createdAt: new Date().toISOString()
    };

    characters.push(newCharacter);

    await saveCharacters(characters);

    return {
        created: true,
        character: newCharacter
    };
};

// 元ネタに別名を追加する
const addRelatedWorkAlias = async (relatedWorkId, alias) => {
    const relatedWorks = await loadRelatedWorks();

    const target = relatedWorks.find(
        relatedWork => relatedWork.id === relatedWorkId
    );

    if (!target) {
        throw new Error('対象の元ネタが見つかりません。');
    }

    const normalizedAlias = normalizeName(alias);

    if (!normalizedAlias) {
        throw new Error('別名が空です。');
    }

    const existing = await findRelatedWorks(alias);

    if (existing.length > 0) {
        return {
            added: false,
            matches: existing
        };
    }

    target.aliases = target.aliases || [];

    target.aliases.push(
        alias.trim().normalize('NFKC').replace(/\s+/g, ' ')
    );

    await saveRelatedWorks(relatedWorks);

    return {
        added: true,
        relatedWork: target
    };
};

// キャラクターに別名を追加する
const addCharacterAlias = async (characterId, alias) => {
    const characters = await loadCharacters();

    const target = characters.find(
        character => character.id === characterId
    );

    if (!target) {
        throw new Error('対象のキャラクターが見つかりません。');
    }

    const normalizedAlias = normalizeName(alias);

    if (!normalizedAlias) {
        throw new Error('別名が空です。');
    }

    const formattedAlias = alias
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ');

    // 自分自身の正式名称と同じ場合は追加しない
    if (normalizeName(target.name) === normalizedAlias) {
        return {
            added: false,
            sameAsName: true,
            character: target
        };
    }

    // 自分自身の既存別名と同じ場合は追加しない
    const alreadyAlias = (target.aliases || []).some(
        savedAlias => normalizeName(savedAlias) === normalizedAlias
    );

    if (alreadyAlias) {
        return {
            added: false,
            alreadyAlias: true,
            character: target
        };
    }

    // 重複判定は名前変更と同じく「同じ元ネタ内での衝突」だけを防ぐ。
    // 関連元ネタが異なる同名キャラクター（別人）は許容する。
    // 元ネタ未設定同士は同じ範囲とみなして衝突として扱う。
    const matches = await findCharacters(alias);

    const otherMatches = matches.filter(
        character => character.id !== characterId
    );

    const targetWorkIds = target.relatedWorkIds || [];

    const collidingMatches = otherMatches.filter(character => {
        const workIds = character.relatedWorkIds || [];

        if (targetWorkIds.length === 0 && workIds.length === 0) {
            return true;
        }

        return workIds.some(workId =>
            targetWorkIds.includes(workId)
        );
    });

    if (collidingMatches.length > 0) {
        return {
            added: false,
            matches: collidingMatches
        };
    }

    const sameNameOthers = otherMatches.filter(
        character => !collidingMatches.includes(character)
    );

    target.aliases = target.aliases || [];

    target.aliases.push(formattedAlias);

    await saveCharacters(characters);

    return {
        added: true,
        character: target,
        alias: formattedAlias,
        sameNameOthers: sameNameOthers
    };
};

// 元ネタ一覧を取得する
const getRelatedWorkList = async () => {
    const relatedWorks = await loadRelatedWorks();

    return relatedWorks.sort((a, b) =>
        a.name.localeCompare(b.name, 'ja')
    );
};

// キャラクター一覧を取得する
const getCharacterList = async () => {
    const characters = await loadCharacters();

    return characters.sort((a, b) =>
        a.name.localeCompare(b.name, 'ja')
    );
};

// キャラクターの登録数を取得する
const getCharacterCount = async () => {
    const characters = await loadCharacters();

    return characters.length;
};

// 元ネタに関連付けられたキャラクターを取得する
const getCharactersByRelatedWork = async (relatedWorkId) => {
    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    const characters = await loadCharacters();

    return characters.filter(character =>
        (character.relatedWorkIds || []).includes(relatedWorkId)
    );
};

// IDから元ネタを取得する
const getRelatedWorkById = async (id) => {
    const relatedWorks = await loadRelatedWorks();

    return relatedWorks.find(
        relatedWork => relatedWork.id === id
    ) || null;
};

// IDからキャラクターを取得する
const getCharacterById = async (id) => {
    const characters = await loadCharacters();

    return characters.find(
        character => character.id === id
    ) || null;
};

// 作品に元ネタを関連付ける
const addRelatedWorkToArtwork = async (artworkId, relatedWorkId) => {
    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const artwork = artworks.find(
        item => item.id === artworkId
    );

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    artwork.relatedWorkIds = artwork.relatedWorkIds || [];

    if (artwork.relatedWorkIds.includes(relatedWorkId)) {
        return {
            added: false,
            artwork: artwork,
            relatedWork: relatedWork
        };
    }

    artwork.relatedWorkIds.push(relatedWorkId);

    await saveJsonFile(DATA_FILE, artworks);

    return {
        added: true,
        artwork: artwork,
        relatedWork: relatedWork
    };
};

// 作品にキャラクターを関連付ける
const addCharacterToArtwork = async (artworkId, characterId) => {
    const character = await getCharacterById(characterId);

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const artwork = artworks.find(
        item => item.id === artworkId
    );

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    artwork.characterIds = artwork.characterIds || [];

    if (artwork.characterIds.includes(characterId)) {
        return {
            added: false,
            artwork: artwork,
            character: character
        };
    }

    artwork.characterIds.push(characterId);

    await saveJsonFile(DATA_FILE, artworks);

    return {
        added: true,
        artwork: artwork,
        character: character
    };
};

// キャラクターに元ネタを関連付ける
const addRelatedWorkToCharacter = async (characterId, relatedWorkId) => {
    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    const characters = await loadCharacters();

    const character = characters.find(
        item => item.id === characterId
    );

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    character.relatedWorkIds = character.relatedWorkIds || [];

    if (character.relatedWorkIds.includes(relatedWorkId)) {
        return {
            added: false,
            character: character,
            relatedWork: relatedWork
        };
    }

    character.relatedWorkIds.push(relatedWorkId);

    await saveCharacters(characters);

    return {
        added: true,
        character: character,
        relatedWork: relatedWork
    };
};

// キャラクターに関連付けられた元ネタを取得する
const getRelatedWorksByCharacter = async (characterId) => {
    const characters = await loadCharacters();

    const character = characters.find(
        item => item.id === characterId
    );

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    const relatedWorks = await loadRelatedWorks();

    return relatedWorks.filter(relatedWork =>
        (character.relatedWorkIds || []).includes(relatedWork.id)
    );
};

// 元ネタに関連付けられた作品を取得する
const getArtworksByRelatedWork = async (relatedWorkId) => {
    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    return artworks.filter(artwork =>
        (artwork.relatedWorkIds || []).includes(relatedWorkId)
    );
};

// キャラクターに関連付けられた作品を取得する
const getArtworksByCharacter = async (characterId) => {
    const character = await getCharacterById(characterId);

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    return artworks.filter(artwork =>
        (artwork.characterIds || []).includes(characterId)
    );
};

// 作品に関連付けられた元ネタを取得する
const getRelatedWorksByArtwork = async (artworkId) => {
    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const artwork = artworks.find(
        item => item.id === artworkId
    );

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    const relatedWorks = await loadRelatedWorks();

    return relatedWorks.filter(relatedWork =>
        (artwork.relatedWorkIds || []).includes(relatedWork.id)
    );
};

// キャラクターの詳細情報を取得する
const getCharacterDetails = async (characterId) => {
    const character = await getCharacterById(characterId);

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    const relatedWorks = await getRelatedWorksByCharacter(characterId);

    const artworks = await getArtworksByCharacter(characterId);

    return {
        character: character,
        name: character.name,
        aliases: character.aliases || [],
        relatedWorks: relatedWorks,
        relatedWorkCount: relatedWorks.length,
        artworks: artworks,
        artworkCount: artworks.length
    };
};

// キャラクター詳細の表示文を作る
const formatCharacterDetailMessage = (details) => {
    const aliases = details.aliases.length
        ? details.aliases.join('、')
        : 'なし';

    const relatedWorkNames = details.relatedWorks.length
        ? details.relatedWorks.map(work => work.name).join('、')
        : '未設定';

    const artworkTitles = details.artworks
        .slice(0, 10)
        .map(artwork => `・${artwork.title}`)
        .join('\n');

    return (
        `👤 **キャラクターの詳細**\n\n` +
        `**名前：** ${details.name}\n` +
        `**別名：** ${aliases}\n` +
        `**元ネタ：** ${relatedWorkNames}\n` +
        `**関連作品数：** ${details.artworkCount}件\n` +
        (artworkTitles ? `**関連作品：**\n${artworkTitles}\n` : '') +
        (details.artworkCount > 10
            ? '※関連作品は先頭10件を表示しています。\n'
            : '') +
        `**登録ID：** ${details.character.id}`
    );
};


// キャラクターの関連作品一覧の表示文を作る
const formatCharacterArtworksMessage = (character, artworks) => {
    if (artworks.length === 0) {
        return (
            `「${character.name}」に関連付けられた作品はまだありません。\n` +
            '作品にキャラクターを関連付けると、ここに表示されますよ。'
        );
    }

    const artworkList = artworks
        .slice(0, 10)
        .map((artwork, index) =>
            `${index + 1}. **${artwork.title}**\n` +
            `   作者：${artwork.author || '不明'}`
        )
        .join('\n\n');

    return (
        `👤 **${character.name} の関連作品一覧**\n\n` +
        `登録作品数：${artworks.length}件\n\n` +
        artworkList +
        (artworks.length > 10
            ? '\n\n※関連作品は先頭10件を表示しています。'
            : '')
    );
};

// 元ネタが作品で使用されているか確認する
const checkRelatedWorkUsage = async (relatedWorkId) => {
    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const relatedArtworks = artworks.filter(artwork =>
        (artwork.relatedWorkIds || []).includes(relatedWorkId)
    );

    return {
        relatedWork: relatedWork,
        count: relatedArtworks.length,
        artworks: relatedArtworks
    };
};

// 元ネタの登録数を取得する
const getRelatedWorkCount = async () => {
    const relatedWorks = await loadRelatedWorks();

    return relatedWorks.length;
};

// キャラクターが作品で使用されているか確認する
const checkCharacterUsage = async (characterId) => {
    const character = await getCharacterById(characterId);

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const relatedArtworks = artworks.filter(artwork =>
        (artwork.characterIds || []).includes(characterId)
    );

    return {
        character: character,
        count: relatedArtworks.length,
        artworks: relatedArtworks
    };
};

// 元ネタの正式名称を変更する
const renameRelatedWork = async (relatedWorkId, newName) => {
    const relatedWorks = await loadRelatedWorks();

    const target = relatedWorks.find(
        relatedWork => relatedWork.id === relatedWorkId
    );

    if (!target) {
        throw new Error('元ネタが見つかりません。');
    }

    const normalizedName = normalizeName(newName);

    if (!normalizedName) {
        throw new Error('新しい元ネタ名が空です。');
    }

    const matches = await findRelatedWorks(newName);

    const otherMatches = matches.filter(
        relatedWork => relatedWork.id !== relatedWorkId
    );

    if (otherMatches.length > 0) {
        return {
            renamed: false,
            matches: otherMatches
        };
    }

    const formattedName = newName
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ');

    if (normalizeName(target.name) === normalizedName) {
        return {
            renamed: false,
            unchanged: true,
            relatedWork: target
        };
    }

    target.name = formattedName;

    // 新しい正式名称が自分の別名にも登録されていた場合は整理する
    target.aliases = (target.aliases || []).filter(
        alias => normalizeName(alias) !== normalizedName
    );

    await saveRelatedWorks(relatedWorks);

    return {
        renamed: true,
        relatedWork: target
    };
};

// キャラクターの正式名称を変更する
const renameCharacter = async (characterId, newName) => {
    const characters = await loadCharacters();

    const target = characters.find(
        character => character.id === characterId
    );

    if (!target) {
        throw new Error('キャラクターが見つかりません。');
    }

    const normalizedName = normalizeName(newName);

    if (!normalizedName) {
        throw new Error('新しいキャラクター名が空です。');
    }

    const formattedName = newName
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ');

    if (normalizeName(target.name) === normalizedName) {
        return {
            renamed: false,
            unchanged: true,
            character: target
        };
    }

    // 重複判定は「同じ元ネタ内での衝突」だけを防ぐ。
    // 関連元ネタが異なる同名キャラクター（別人）は許容する。
    // 元ネタ未設定同士は同じ範囲とみなして衝突として扱う。
    const matches = await findCharacters(newName);

    const otherMatches = matches.filter(
        character => character.id !== characterId
    );

    const targetWorkIds = target.relatedWorkIds || [];

    const collidingMatches = otherMatches.filter(character => {
        const workIds = character.relatedWorkIds || [];

        if (targetWorkIds.length === 0 && workIds.length === 0) {
            return true;
        }

        return workIds.some(workId =>
            targetWorkIds.includes(workId)
        );
    });

    if (collidingMatches.length > 0) {
        return {
            renamed: false,
            matches: collidingMatches
        };
    }

    const sameNameOthers = otherMatches.filter(
        character => !collidingMatches.includes(character)
    );

    target.name = formattedName;

    // 新しい正式名称が自分の別名にも登録されていた場合は整理する
    target.aliases = (target.aliases || []).filter(
        alias => normalizeName(alias) !== normalizedName
    );

    await saveCharacters(characters);

    return {
        renamed: true,
        character: target,
        sameNameOthers: sameNameOthers
    };
};

// キャラクター名変更を実行し、結果の表示文を作る
const executeCharacterRename = async (character, newName) => {
    const oldName = character.name;
    const result = await renameCharacter(character.id, newName);

    if (!result.renamed) {
        if (result.unchanged) {
            return '指定された名前は、現在のキャラクター名と同じです。';
        }

        const candidates = [];

        for (const match of result.matches) {
            const works = await getRelatedWorksByCharacter(match.id);
            candidates.push(
                `・${match.name}` +
                `（元ネタ：${works.map(work => work.name).join('、') || '未設定'}）`
            );
        }

        return (
            `「${newName}」は同じ元ネタの別のキャラクターで` +
            '既に使用されています。\n\n' +
            candidates.join('\n') +
            '\n\n同じ元ネタ内では同名にできないので、' +
            '別の名前を教えてくださいね。'
        );
    }

    let message =
        'キャラクターの名前を変更しました。\n\n' +
        `変更前：${oldName}\n` +
        `変更後：${result.character.name}\n` +
        `登録ID：${result.character.id}`;

    if (result.sameNameOthers?.length > 0) {
        message +=
            '\n\n※別の元ネタに同名のキャラクターがいますが、' +
            '別人として区別して登録しています。';
    }

    return message;
};

// キャラクターへの別名追加を実行し、結果の表示文を作る
const executeCharacterAliasAdd = async (character, alias) => {
    const result = await addCharacterAlias(character.id, alias);

    if (!result.added) {
        if (result.sameAsName) {
            return (
                `「${alias}」は、キャラクター「${character.name}」の` +
                '正式名称と同じです。\n' +
                '別名として追加する必要はありませんよ。'
            );
        }

        if (result.alreadyAlias) {
            return (
                `「${alias}」は、既にキャラクター「${character.name}」の` +
                '別名として登録されています。'
            );
        }

        const candidates = [];

        for (const match of result.matches) {
            const works = await getRelatedWorksByCharacter(match.id);
            candidates.push(
                `・${match.name}` +
                `（元ネタ：${works.map(work => work.name).join('、') || '未設定'}）`
            );
        }

        return (
            `「${alias}」は同じ元ネタの別のキャラクターで` +
            '既に使用されています。\n\n' +
            candidates.join('\n') +
            '\n\n同じ元ネタ内では同じ名前・別名にできないので、' +
            '別の別名を教えてくださいね。'
        );
    }

    let message =
        '別名を追加しました。\n\n' +
        `👤 キャラクター：${result.character.name}\n` +
        `🔖 追加した別名：${result.alias}\n` +
        `別名一覧：${(result.character.aliases || []).join('、') || 'なし'}`;

    if (result.sameNameOthers?.length > 0) {
        message +=
            '\n\n※別の元ネタに同じ名前・別名のキャラクターがいますが、' +
            '別人として区別して登録しています。';
    }

    return message;
};

// 元ネタの別名を削除する
const removeRelatedWorkAlias = async (relatedWorkId, alias) => {
    const relatedWorks = await loadRelatedWorks();

    const target = relatedWorks.find(
        relatedWork => relatedWork.id === relatedWorkId
    );

    if (!target) {
        throw new Error('元ネタが見つかりません。');
    }

    const normalizedAlias = normalizeName(alias);

    if (!normalizedAlias) {
        throw new Error('削除する別名が空です。');
    }

    target.aliases = target.aliases || [];

    const aliasIndex = target.aliases.findIndex(
        savedAlias => normalizeName(savedAlias) === normalizedAlias
    );

    if (aliasIndex === -1) {
        return {
            removed: false,
            relatedWork: target
        };
    }

    const removedAlias = target.aliases.splice(aliasIndex, 1)[0];

    await saveRelatedWorks(relatedWorks);

    return {
        removed: true,
        removedAlias: removedAlias,
        relatedWork: target
    };
};

// キャラクターの別名を削除する
const removeCharacterAlias = async (characterId, alias) => {
    const characters = await loadCharacters();

    const target = characters.find(
        character => character.id === characterId
    );

    if (!target) {
        throw new Error('キャラクターが見つかりません。');
    }

    const normalizedAlias = normalizeName(alias);

    if (!normalizedAlias) {
        throw new Error('削除する別名が空です。');
    }

    target.aliases = target.aliases || [];

    const aliasIndex = target.aliases.findIndex(
        savedAlias => normalizeName(savedAlias) === normalizedAlias
    );

    if (aliasIndex === -1) {
        return {
            removed: false,
            character: target
        };
    }

    const removedAlias = target.aliases.splice(aliasIndex, 1)[0];

    await saveCharacters(characters);

    return {
        removed: true,
        removedAlias: removedAlias,
        character: target
    };
};


// キャラクターの別名削除を実行し、結果の表示文を作る
const executeCharacterAliasRemove = async (character, alias) => {
    if (normalizeName(alias) === normalizeName(character.name)) {
        return (
            `「${alias}」は、キャラクター「${character.name}」の` +
            '正式名称です。\n' +
            '正式名称は別名として削除できませんよ。' +
            '名前を変えたい場合は、名前変更で教えてくださいね。\n\n' +
            `別名一覧：${(character.aliases || []).join('、') || 'なし'}`
        );
    }

    const result = await removeCharacterAlias(character.id, alias);

    if (!result.removed) {
        return (
            `「${alias}」という別名は、キャラクター` +
            `「${result.character.name}」に登録されていません。\n\n` +
            `別名一覧：${(result.character.aliases || []).join('、') || 'なし'}`
        );
    }

    return (
        '別名を削除しました。\n\n' +
        `👤 キャラクター：${result.character.name}\n` +
        `🔖 削除した別名：${result.removedAlias}\n` +
        `別名一覧：${(result.character.aliases || []).join('、') || 'なし'}`
    );
};

// キャラクター削除の確認文を作る
const formatCharacterDeleteConfirmation = (character, relatedWorks) => {
    return (
        'このキャラクターを削除しますか？\n' +
        '削除すると元に戻せません。\n\n' +
        `👤 名前：${character.name}\n` +
        `📚 元ネタ：${relatedWorks.map(work => work.name).join('、') || '未設定'}\n` +
        `🔖 別名：${(character.aliases || []).join('、') || 'なし'}\n\n` +
        '削除する場合は「削除する」と送ってくださいね。\n' +
        '（やめる場合は「キャンセル」と送ってください）'
    );
};

// キャラクター削除の確認待ちをセットし、確認文を返す
// 作品に関連付けられている場合は確認に進まず、その旨を返す
const requestCharacterDeleteConfirmation = async (userId, character) => {
    const usage = await checkCharacterUsage(character.id);

    if (usage.count > 0) {
        return (
            `「${character.name}」は作品に関連付けられているため削除できません。\n\n` +
            `関連作品数：${usage.count}件\n` +
            '先に作品との関連付けを解除してくださいね。'
        );
    }

    const relatedWorks = await getRelatedWorksByCharacter(character.id);

    characterDeleteConfirmations.set(userId, {
        id: character.id,
        name: character.name
    });

    return createChoicePayload(
        userId,
        formatCharacterDeleteConfirmation(character, relatedWorks),
        confirmationChoices('🗑️ 削除する', '削除する', true),
        characterDeleteConfirmations
    );
};

// キャラクター削除を実行し、結果の表示文を作る
const executeCharacterDelete = async (character) => {
    const result = await deleteCharacter(character.id);

    if (!result.deleted) {
        return (
            `「${character.name}」は作品に関連付けられているため削除できません。\n\n` +
            `関連作品数：${result.count}件\n` +
            '先に作品との関連付けを解除してくださいね。'
        );
    }

    return (
        'キャラクターを削除しました。\n\n' +
        `👤 削除した名前：${result.character.name}\n` +
        `🆔 登録ID：${result.character.id}`
    );
};

// 作品一覧を読み込む（ファイルがなければ空として扱う）
const loadArtworks = async () => {
    try {
        const data = await readJsonText(DATA_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

// 作品へのタグ追加・解除を実行し、結果の表示文を作る
// tagNames は複数指定に対応する。未登録タグは確認待ちにして案内文を返す
const executeArtworkTags = async (userId, artwork, tagNames, action) => {
    const resolvedTags = [];
    const unregisteredNames = [];

    for (const tagName of tagNames) {
        const matches = await findTags(tagName);

        if (matches.length > 0) {
            resolvedTags.push(matches[0]);
        } else if (action === 'add') {
            unregisteredNames.push(tagName);
        } else {
            unregisteredNames.push(tagName);
        }
    }

    if (action === 'add' && unregisteredNames.length > 0) {
        const similarLines = [];

        for (const name of unregisteredNames) {
            const similarTags = await findSimilarTags(name);

            if (similarTags.length > 0) {
                similarLines.push(
                    `「${name}」に似たタグ：` +
                    similarTags.slice(0, 5)
                        .map(tag => tag.name).join('、')
                );
            }
        }

        artworkTagConfirmations.set(userId, {
            artwork: { id: artwork.id, title: artwork.title },
            tagNames: tagNames
        });

        return createChoicePayload(userId,
            'まだ登録されていないタグがあります。\n\n' +
            unregisteredNames.map(name => `・${name}`).join('\n') +
            (similarLines.length > 0
                ? `\n\n${similarLines.join('\n')}`
                : '') +
            '\n\n新しいタグとして登録して、作品に追加しますか？\n' +
            '登録する場合は「登録する」、やめる場合は「キャンセル」と送ってくださいね。',
            confirmationChoices('🏷️ 登録する', '登録する'),
            artworkTagConfirmations
        );
    }

    const addedNames = [];
    const alreadyNames = [];
    const removedNames = [];
    const notAttachedNames = [];
    let latestArtwork = artwork;

    for (const tag of resolvedTags) {
        if (action === 'add') {
            const result = await addTagToArtwork(artwork.id, tag.id);
            latestArtwork = result.artwork;

            if (result.added) {
                addedNames.push(tag.name);
            } else {
                alreadyNames.push(tag.name);
            }
        } else {
            const result = await removeTagFromArtwork(artwork.id, tag.id);
            latestArtwork = result.artwork;

            if (result.removed) {
                removedNames.push(tag.name);
            } else {
                notAttachedNames.push(tag.name);
            }
        }
    }

    // 最新の作品データから現在のタグ一覧を作る
    const artworks = await loadArtworks();
    const currentArtwork =
        artworks.find(item => item.id === artwork.id) || latestArtwork;
    const currentTags = await getTagsByArtwork(currentArtwork);
    const currentTagNames =
        currentTags.map(tag => tag.name).join('、') || 'なし';

    const lines = [];

    if (action === 'add') {
        if (addedNames.length > 0) {
            lines.push(
                '作品にタグを追加しました。\n\n' +
                `🎨 作品：${artwork.title}\n` +
                `🏷️ 追加したタグ：${addedNames.join('、')}`
            );
        }

        if (alreadyNames.length > 0) {
            lines.push(
                `作品「${artwork.title}」には、既にタグ` +
                `「${alreadyNames.join('、')}」が付いています。`
            );
        }
    } else {
        if (removedNames.length > 0) {
            lines.push(
                '作品からタグを外しました。\n\n' +
                `🎨 作品：${artwork.title}\n` +
                `🏷️ 外したタグ：${removedNames.join('、')}`
            );
        }

        const missingNames = [...notAttachedNames, ...unregisteredNames];

        if (missingNames.length > 0) {
            lines.push(
                `作品「${artwork.title}」には、タグ` +
                `「${missingNames.join('、')}」は付いていません。`
            );
        }
    }

    lines.push(`現在のタグ：${currentTagNames}`);

    return lines.join('\n\n');
};

// 作品へのキャラクター追加を実行し、結果の表示文を作る
const executeArtworkCharacterAdd = async (artwork, character) => {
    const result = await addCharacterToArtwork(
        artwork.id,
        character.id
    );

    const works = await getRelatedWorksByCharacter(character.id);
    const workNames =
        works.map(work => work.name).join('、') || '未設定';

    if (!result.added) {
        return (
            `作品「${result.artwork.title}」には、既に` +
            `キャラクター「${result.character.name}」` +
            `（元ネタ：${workNames}）が関連付けられています。`
        );
    }

    return (
        '作品にキャラクターを追加しました。\n\n' +
        `🎨 作品：${result.artwork.title}\n` +
        `👤 キャラクター：${result.character.name}\n` +
        `📚 元ネタ：${workNames}\n\n` +
        `「しの、キャラクター『${result.character.name}』の` +
        '関連作品を見せて」で確認できますよ。'
    );
};

// 作品が決まった状態でキャラクターを特定し、追加まで進める
// 同名キャラクターが複数いる場合は候補選択待ちにして案内文を返す
const continueArtworkCharacterAdd = async (
    userId,
    artwork,
    characterName
) => {
    const matches = await findCharacters(characterName);

    if (matches.length === 0) {
        return (
            `「${characterName}」というキャラクターは` +
            '見つかりませんでした……。\n' +
            '名前や別名を確認してみてくださいね。'
        );
    }

    if (matches.length > 1) {
        const candidates = [];

        for (const [index, character] of matches.entries()) {
            const works = await getRelatedWorksByCharacter(
                character.id
            );

            candidates.push(
                `${index + 1}. **${character.name}**\n` +
                `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}\n` +
                `   別名：${(character.aliases || []).join('、') || 'なし'}`
            );
        }

        artworkCharacterAddSelections.set(userId, {
            step: 'character',
            artwork: {
                id: artwork.id,
                title: artwork.title
            },
            candidates: matches.map(character => ({
                id: character.id,
                name: character.name,
                aliases: character.aliases || []
            }))
        });

        return createChoicePayload(userId,
            `「${characterName}」という名前のキャラクターが` +
            `複数見つかりました。\n\n${candidates.join('\n\n')}\n\n` +
            `どのキャラクターを作品「${artwork.title}」に` +
            '追加しますか？番号で選んでくださいね。\n' +
            '（やめる場合は「キャンセル」と送ってください）',
            candidateChoices(candidateLabels(candidates)),
            artworkCharacterAddSelections
        );
    }

    return executeArtworkCharacterAdd(artwork, matches[0]);
};

// 作品からのキャラクター解除を実行し、結果の表示文を作る
const executeArtworkCharacterRemove = async (artwork, character) => {
    const result = await removeCharacterFromArtwork(
        artwork.id,
        character.id
    );

    const works = await getRelatedWorksByCharacter(character.id);
    const workNames =
        works.map(work => work.name).join('、') || '未設定';

    if (!result.removed) {
        return (
            `作品「${result.artwork.title}」には、` +
            `キャラクター「${result.character.name}」` +
            `（元ネタ：${workNames}）は` +
            '関連付けられていません。'
        );
    }

    return (
        '作品からキャラクターを解除しました。\n\n' +
        `🎨 作品：${result.artwork.title}\n` +
        `👤 キャラクター：${result.character.name}\n` +
        `📚 元ネタ：${workNames}\n\n` +
        `「しの、キャラクター『${result.character.name}』の` +
        '関連作品を見せて」で確認できますよ。'
    );
};

// 作品が決まった状態でキャラクターを特定し、解除まで進める
// 同名キャラクターが複数いる場合は候補選択待ちにして案内文を返す
const continueArtworkCharacterRemove = async (
    userId,
    artwork,
    characterName
) => {
    const matches = await findCharacters(characterName);

    if (matches.length === 0) {
        return (
            `「${characterName}」というキャラクターは` +
            '見つかりませんでした……。\n' +
            '名前や別名を確認してみてくださいね。'
        );
    }

    if (matches.length > 1) {
        const candidates = [];

        for (const [index, character] of matches.entries()) {
            const works = await getRelatedWorksByCharacter(
                character.id
            );

            candidates.push(
                `${index + 1}. **${character.name}**\n` +
                `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}\n` +
                `   別名：${(character.aliases || []).join('、') || 'なし'}`
            );
        }

        artworkCharacterRemoveSelections.set(userId, {
            step: 'character',
            artwork: {
                id: artwork.id,
                title: artwork.title
            },
            candidates: matches.map(character => ({
                id: character.id,
                name: character.name,
                aliases: character.aliases || []
            }))
        });

        return createChoicePayload(userId,
            `「${characterName}」という名前のキャラクターが` +
            `複数見つかりました。\n\n${candidates.join('\n\n')}\n\n` +
            `どのキャラクターを作品「${artwork.title}」から` +
            '解除しますか？番号で選んでくださいね。\n' +
            '（やめる場合は「キャンセル」と送ってください）',
            candidateChoices(candidateLabels(candidates)),
            artworkCharacterRemoveSelections
        );
    }

    return executeArtworkCharacterRemove(artwork, matches[0]);
};

// 元ネタを削除する
const deleteRelatedWork = async (relatedWorkId) => {
    const usage = await checkRelatedWorkUsage(relatedWorkId);

    if (usage.count > 0) {
        return {
            deleted: false,
            reason: 'in_use',
            count: usage.count,
            artworks: usage.artworks
        };
    }

    const relatedWorks = await loadRelatedWorks();

    const targetIndex = relatedWorks.findIndex(
        relatedWork => relatedWork.id === relatedWorkId
    );

    if (targetIndex === -1) {
        throw new Error('元ネタが見つかりません。');
    }

    const deletedRelatedWork = relatedWorks.splice(targetIndex, 1)[0];

    await saveRelatedWorks(relatedWorks);

    return {
        deleted: true,
        relatedWork: deletedRelatedWork
    };
};

// キャラクターを削除する
const deleteCharacter = async (characterId) => {
    const usage = await checkCharacterUsage(characterId);

    if (usage.count > 0) {
        return {
            deleted: false,
            reason: 'in_use',
            count: usage.count,
            artworks: usage.artworks
        };
    }

    const characters = await loadCharacters();

    const targetIndex = characters.findIndex(
        character => character.id === characterId
    );

    if (targetIndex === -1) {
        throw new Error('キャラクターが見つかりません。');
    }

    const deletedCharacter = characters.splice(targetIndex, 1)[0];

    await saveCharacters(characters);

    return {
        deleted: true,
        character: deletedCharacter
    };
};

// 作品と元ネタの関連付けを解除する
const removeRelatedWorkFromArtwork = async (artworkId, relatedWorkId) => {
    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const artwork = artworks.find(
        item => item.id === artworkId
    );

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    const relatedWork = await getRelatedWorkById(relatedWorkId);

    if (!relatedWork) {
        throw new Error('元ネタが見つかりません。');
    }

    artwork.relatedWorkIds = artwork.relatedWorkIds || [];

    const index = artwork.relatedWorkIds.indexOf(relatedWorkId);

    if (index === -1) {
        return {
            removed: false,
            artwork: artwork,
            relatedWork: relatedWork
        };
    }

    artwork.relatedWorkIds.splice(index, 1);

    await saveJsonFile(DATA_FILE, artworks);

    return {
        removed: true,
        artwork: artwork,
        relatedWork: relatedWork
    };
};

// 作品とキャラクターの関連付けを解除する
const removeCharacterFromArtwork = async (artworkId, characterId) => {
    const data = await readJsonText(DATA_FILE);
    const artworks = JSON.parse(data);

    const artwork = artworks.find(
        item => item.id === artworkId
    );

    if (!artwork) {
        throw new Error('作品が見つかりません。');
    }

    const character = await getCharacterById(characterId);

    if (!character) {
        throw new Error('キャラクターが見つかりません。');
    }

    artwork.characterIds = artwork.characterIds || [];

    const index = artwork.characterIds.indexOf(characterId);

    if (index === -1) {
        return {
            removed: false,
            artwork: artwork,
            character: character
        };
    }

    artwork.characterIds.splice(index, 1);

    await saveJsonFile(DATA_FILE, artworks);

    return {
        removed: true,
        artwork: artwork,
        character: character
    };
};

// 作者一覧を取得する
const getAuthors = async () => {
    try {
        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        // 作者プルダウンの選択肢として不正な値（空文字・空白のみ・
        // 文字列以外）が混ざると、Discord側で表示全体が失敗するため除く
        return [...new Set(
            artworks
                .map(artwork => artwork.author)
                .filter(author =>
                    typeof author === 'string' && author.trim()
                )
                .map(author => author.trim())
        )];
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

// 作者選択メニューを作成する
const createAuthorMenu = (userId, authors, token) => {
    const options = [
        {
            label: '自分',
            description: '登録者本人を作者にする',
            value: 'self'
        },
        ...authors.slice(0, 23).map((author, index) => ({
            label: author.slice(0, 100),
            description: '登録済みの作者',
            value: `author_${index}`
        })),
        {
            label: '新しい作者',
            description: '新しい作者名を入力する',
            value: 'new'
        }
    ];

    const menu = new StringSelectMenuBuilder()
        .setCustomId(token ? `author_select_${userId}_${token}` : `author_select_${userId}`)
        .setPlaceholder('作品の作者を選択してください')
        .addOptions(options);

    return new ActionRowBuilder().addComponents(menu);
};

// メニューのカテゴリボタン（直感的UI改善・第1段階）
// 言い方を覚えなくても、ボタンからできることと例文を確認できる入口。
const createMenuButtons = () => {
    const button = (customId, label, style) =>
        new ButtonBuilder()
            .setCustomId(customId)
            .setLabel(label)
            .setStyle(style);

    return [
        new ActionRowBuilder().addComponents(
            button('menu_register', '🎨 作品を登録', ButtonStyle.Primary),
            button('menu_browse', '🔍 作品を見る・探す', ButtonStyle.Secondary),
            button('menu_tags', '🏷️ タグ', ButtonStyle.Secondary)
        ),
        new ActionRowBuilder().addComponents(
            button(
                'menu_characters',
                '👤 キャラクター・元ネタ',
                ButtonStyle.Secondary
            ),
            button('menu_others', '📚 その他', ButtonStyle.Secondary)
        )
    ];
};

// メニューボタン付きのメッセージを作る

// ===== 琴真志乃の声 =====
// 穏やかで礼儀正しく、文学的・知的な口調。古風すぎる言い回しや
// 過剰な「〜でございます」は避け、日常会話は自然に。
// 作品だけでなく作り手のことも忘れない、という軸をにじませる。
const pickShinoLine = (lines) =>
    lines[Math.floor(Math.random() * lines.length)];

const SHINO_MENU_GREETINGS = [
    'ART MEMORYのメニューです。\n' +
    '知りたいカテゴリのボタンを押してくださいね。' +
    '言い方を全部覚えなくても大丈夫ですよ。',
    'はい、こちらがメニューです。\n' +
    'カテゴリのボタンから選んでくださいね。' +
    '言葉で伝えてくださっても、もちろん構いません。',
    'お呼びでしょうか。ART MEMORYのメニューです。\n' +
    '下のボタンから、したいことを選んでくださいね。'
];

const SHINO_NOT_UNDERSTOOD = [
    'ごめんなさい、うまく聞き取れませんでした……。\n' +
    'よかったら、下のボタンから選んでくださいね。',
    '申し訳ありません。私の聞き取りが足りなかったようです。\n' +
    '下のボタンから選んでいただけますか。',
    'うまく受け取れませんでした。ごめんなさい。\n' +
    '言葉を変えて伝えてくださるか、下のボタンをどうぞ。'
];

const SHINO_REGISTRATION_DONE = [
    '作品を登録しました。大切に預かりますね。',
    '登録が済みました。この作品も、作った方のことも、' +
    'きちんと覚えておきます。',
    'ありがとうございます。新しい作品を、記録に加えました。',
    '登録しました。後から見返せるように、' +
    'ここに残しておきますね。'
];

const SHINO_FAVORITE_ADDED = [
    'お気に入りに加えました。',
    'お気に入りに登録しました。何度でも見返してくださいね。',
    '承知しました。お気に入りに入れておきます。'
];

// 隠し返答（イースターエッグ）
// 通常のコマンド判定をすべて通過した後にだけ照合するので、
// 既存コマンドを邪魔しない。引用符内の名前は判定から除く。
const SHINO_HIDDEN_REPLIES = [
    {
        // 名前だけの呼びかけ（「シノちゃん！」「志乃さん。」
        // 「しの〜」など）。AIを使わず、短く応じる。
        pattern: /^[\s!！?？。、,，…‥〜～ー―—–－-]*$/,
        lines: [
            'はい、ここにいますよ。どうなさいましたか。',
            'ふふ、呼ばれましたね。何かお話ししましょうか。',
            'はい。今日は、どんなお話でしょうか。'
        ]
    },
    {
        pattern: /お菓子|甘いもの|好きなもの|好物|スイーツ/,
        lines: [
            '甘いものは、好きですよ。新しいお菓子に出会うと、' +
            'つい足を止めてしまいます。',
            'お菓子の話ですか。……ふふ、少し嬉しくなってしまいますね。' +
            '時代ごとに味も形も変わるのが、面白いところです。',
            '好きなものは、お菓子でしょうか。美味しいものを前にすると、' +
            'どうしても素直になってしまいます。'
        ]
    },
    {
        pattern: /目を開けて|目を開いて|目を閉じて|目、?開いて|目が閉じて/,
        lines: [
            '目は、普段は閉じているのが自然なのです。' +
            '見えていないわけではありませんよ。',
            'ふふ、気になりますか。必要なときには、自然と開きます。' +
            '今はこのままで、穏やかにいさせてくださいね。'
        ]
    },
    {
        pattern: /何歳|年齢|いくつ(です|なの|ですか)|おいくつ/,
        lines: [
            '年齢ですか。……数えるのを、だいぶ前にやめてしまいました。',
            'ふふ、それは秘密にさせてください。' +
            '皆さんよりは、少し長く生きていると思います。'
        ]
    },
    {
        pattern: /正体|何者|人間なの|人間ですか|妖怪|神様|幽霊/,
        lines: [
            '私が何者か、ですか。……説明するつもりは、あまりないのです。' +
            '志乃、と呼んでくだされば、それで十分ですよ。',
            'ふふ、どうでしょう。分からなくても、' +
            '作品を預かることはできますから。'
        ]
    },
    {
        pattern: /覚えて(る|います|ます)|忘れないで|忘れちゃ/,
        lines: [
            '覚えていますよ。作品だけでなく、その作品を作った人のことも。' +
            'それが、私の決めたことですから。',
            '忘れません。関わってくださった方のことは、' +
            '大切に覚えておきます。'
        ]
    },
    {
        pattern: /絵が下手|下手で|下手くそ|才能(が)?ない|描けない|上手く描け|うまく描け|やめたい|辞めたい/,
        lines: [
            '下手かどうかで、作品の価値は決まりませんよ。' +
            '作ろうとした時間も、迷った過程も、すべて記録に残るものです。',
            '……それ以上、自分を卑下なさらないでください。' +
            '描き続けてきたことは、作品が証明しています。',
            '休むことは、悪いことではありません。' +
            'ただ、作る楽しさまで失ってしまわないでくださいね。'
        ]
    },
    {
        pattern: /疲れた|しんどい|つらい|辛い|眠い/,
        lines: [
            'お疲れのようですね。少し休んでください。' +
            '作品は逃げませんから、ここで預かっておきます。',
            '無理はなさらないでくださいね。' +
            '休んで、また作りたくなったときに声をかけてください。'
        ]
    },
    {
        pattern: /寂しい|さみしい|孤独/,
        lines: [
            '寂しいときは、ここに来てください。' +
            '皆さんの作品が、静かに待っていますよ。',
            '……私も、時々寂しくなります。' +
            'だからこそ、記録を残すことが大切なのだと思います。'
        ]
    },
    {
        pattern: /おはよう/,
        lines: [
            'おはようございます。今日も、よい創作の日になりますように。',
            'おはようございます。朝の光は、作品を眺めるのにちょうどよいですね。'
        ]
    },
    {
        pattern: /おやすみ/,
        lines: [
            'おやすみなさい。作品はここで守っておきますから、' +
            '安心して休んでくださいね。',
            'おやすみなさい。よい夢を。'
        ]
    },
    {
        pattern: /こんにちは|こんばんは/,
        lines: [
            'こんにちは。今日は、どんな作品に出会えるでしょうか。',
            'こんばんは。静かな時間に、作品を見返すのもよいものですよ。'
        ]
    },
    {
        pattern: /ありがとう/,
        lines: [
            'こちらこそ、いつもありがとうございます。' +
            '皆さんの作品を預かれることが、私の喜びです。',
            'どういたしまして。お役に立てたなら、何よりです。',
            'ふふ、こちらこそ。声をかけてくださって、ありがとうございます。'
        ]
    },
    {
        pattern: /お疲れ|おつかれ/,
        lines: [
            'ありがとうございます。私は疲れませんから、' +
            'どうぞお気遣いなく。',
            'お気遣い、ありがとうございます。' +
            '皆さんが休んでいる間も、記録はここにありますよ。'
        ]
    },
    {
        pattern: /かわいい|可愛い|綺麗|きれいですね|美しいですね/,
        lines: [
            '……ありがとうございます。少し、照れてしまいますね。',
            'ふふ、お上手ですね。ありがたく受け取っておきます。'
        ]
    },
    {
        pattern: /(志乃|しの)(が|のことが)?(好き|大好き)|愛して/,
        lines: [
            'ありがとうございます。そのお気持ちは、大切に受け取りますね。' +
            '私は、皆さんの作品と一緒にここにいます。',
            'ふふ、嬉しいですよ。では、これからも作品を預からせてくださいね。'
        ]
    },
    {
        pattern: /名前の由来|どうして志乃|なんで志乃|琴真って/,
        lines: [
            '琴真志乃。……よい響きでしょう。由来は、秘密にさせてください。',
            '名前は、いただいたものです。大切にしていますよ。'
        ]
    },
    {
        pattern: /怒って(る|ます)|怒らないで|ごめんなさい|すみません/,
        lines: [
            '怒っていませんよ。どうぞ、お気になさらず。',
            '大丈夫です。謝るようなことは、何もありません。'
        ]
    },
    {
        pattern: /昔(の話|話|はどう)|長く生きて|昔から/,
        lines: [
            '昔の表現にも、今の表現にも、それぞれの面白さがあります。' +
            '移り変わりを見てこられたのは、幸せなことでした。',
            '長い時間の中で、多くの作り手に出会いました。' +
            '……覚えていない方も、いるのですけれどね。'
        ]
    },
    {
        pattern: /お茶|紅茶|コーヒー/,
        lines: [
            'お茶ですか。甘いものと一緒だと、なお嬉しいですね。',
            '温かい飲み物は、作品を眺める時間によく合います。'
        ]
    }
];

const findShinoHiddenReply = (text) => {
    const entry = SHINO_HIDDEN_REPLIES.find(
        (item) => item.pattern.test(text)
    );
    return entry ? pickShinoLine(entry.lines) : null;
};

const createMenuMessage = (content) => ({
    content: content,
    components: createMenuButtons()
});

// カテゴリごとの案内文（例文は実際に使える言い方）
const MENU_CATEGORY_HELP = {
    browse:
        '🔍 **作品を見る・探す**\n\n' +
        'こんなふうに話しかけてくださいね。\n\n' +
        '・「しの、作品一覧を見せて」\n' +
        '・「しの、1番の作品の詳細を見せて」\n' +
        '・「しの、作品『○○』を見せて」\n' +
        '・「しの、ランダム表示して」\n' +
        '・「しの、○○さんの作品を見せて」\n' +
        '・「しの、作品『○○』のタイトルを変更して」\n' +
        '・「しの、作品『○○』の作者を変更して」\n' +
        '・「しの、作品『○○』に紹介文を追加して」\n\n' +
        '作品詳細の下のボタンから、お気に入り・タグ追加・' +
        'コメントなどもできますよ。\n\n' +
        '作品を新しく登録したいときは、下の「🎨 作品を登録」' +
        'ボタンを押してくださいね。',
    tags:
        '🏷️ **タグ**\n\n' +
        '作品に自由な分類を付けられます。例えば「水彩」「集合絵」' +
        '「誕生日」「落書き」などです。\n\n' +
        '・「しの、タグ『水彩』を登録して」\n' +
        '・「しの、タグ一覧を見せて」\n' +
        '・「しの、タグ『水彩』を検索して」\n' +
        '・「しの、作品『○○』にタグ『△△』を追加して」\n' +
        '・「しの、作品『○○』からタグ『△△』を外して」\n' +
        '・「しの、タグ『水彩』の作品を見せて」\n' +
        '・「しの、タグ別作品一覧を見せて」\n' +
        '・「しの、タグ『水彩』の名前を『水彩画』に変更して」\n' +
        '・「しの、タグ『水彩』を削除して」',
    characters:
        '👤 **キャラクター・元ネタ**\n\n' +
        '【キャラクター】\n' +
        '・「しの、キャラクター『○○』を登録して」' +
        '（元ネタを聞きますね）\n' +
        '・「しの、キャラクター一覧を見せて」\n' +
        '・「しの、キャラクター『○○』の詳細を見せて」\n' +
        '・「しの、キャラクター『○○』を検索して」\n' +
        '・「しの、キャラクター『○○』の関連作品を見せて」\n' +
        '・「しの、作品『○○』にキャラクター『△△』を追加して」\n' +
        '・「しの、作品『○○』からキャラクター『△△』を解除して」\n' +
        '・「しの、キャラクター『○○』に別名『△△』を追加して」\n' +
        '・「しの、キャラクター『○○』の名前を『△△』に変更して」\n' +
        '・「しの、キャラクター『○○』を削除して」\n\n' +
        '【元ネタ】\n' +
        '・「しの、元ネタ『○○』を登録して」\n' +
        '・「しの、元ネタ一覧を見せて」\n' +
        '・「しの、『○○』のキャラクター一覧を見せて」\n' +
        '・「しの、元ネタ別キャラクター一覧を見せて」\n' +
        '・「しの、作品『○○』に元ネタ『△△』を関連付けて」\n' +
        '・「しの、元ネタ『○○』を『△△』に名前変更して」\n' +
        '・「しの、元ネタ『○○』を削除して」',
    others:
        '📚 **その他**\n\n' +
        '・「しの、アーカイブ情報を見せて」' +
        '（作品数などの概要です）\n' +
        '・「しの、作者一覧を見せて」\n' +
        '・「しの、メニュー」' +
        '（このメニューをもう一度出します）\n\n' +
        '【英語コマンド】\n' +
        '・「しの、登録して」＋画像 … 作品登録を開始' +
        '（「🎨 作品を登録」ボタンでも同じです）\n' +
        '・`!register` … 作品登録を開始\n' +
        '・`!cancel` … 作品登録をキャンセル\n' +
        '・`!favorite 2` … 2番の作品をお気に入りに追加\n' +
        '・`!favorites` … お気に入り一覧\n' +
        '・`!unfavorite 2` … お気に入りから外す\n' +
        '・`!comment 2 この色使い好き！` … 作品にコメント'
};

// ===== 作品登録フロー（直感的UI改善・第2段階） =====
// 画像と一緒に「しの、登録して」、メニューのボタン、!register の
// どれからでも同じ流れになる。確認画面で「登録する」を押すまでは
// 画像ファイルも作品データも保存しないので、途中でやめても残らない。
// 新しい元ネタ・キャラクター・タグも確定時にまとめて作成する。
const REGISTRATION_TIMEOUT_MS =
    Number(process.env.ART_MEMORY_REG_TIMEOUT_MS) || 15 * 60 * 1000;

const registrationTypeLabel = (registration) =>
    registration.type === 'fanart' ? 'ファンアート' : 'オリジナル';

const cancelRegistration = (userId) => {
    const registration = registrations.get(userId);

    if (registration && registration.timer) {
        clearTimeout(registration.timer);
    }

    registrations.delete(userId);
};

// 制限時間（15分）を過ぎたら登録途中の状態を破棄する
const touchRegistration = (registration) => {
    if (registration.timer) {
        clearTimeout(registration.timer);
    }

    registration.timer = setTimeout(async () => {
        if (registrations.get(registration.userId) !== registration) {
            return;
        }

        registrations.delete(registration.userId);

        try {
            if (registration.channel) {
                await registration.channel.send(
                    `<@${registration.userId}> 作品登録の制限時間が` +
                    '過ぎたので、登録を終了しました。\n' +
                    'もう一度「しの、登録して」から始めてくださいね。'
                );
            }
        } catch (error) {
            console.error(error);
        }
    }, REGISTRATION_TIMEOUT_MS);

    if (registration.timer.unref) {
        registration.timer.unref();
    }
};

const startRegistration = (userId, channel) => {
    cancelRegistration(userId);

    const registration = {
        token: randomUUID().slice(0, 8),
        userId: userId,
        channel: channel || null,
        stage: 'image',
        imageBuffer: null,
        imageExtension: null,
        imageFile: null,
        type: null,
        relatedWorkId: null,
        relatedWorkName: null,
        pendingRelatedWorkName: null,
        characterIds: [],
        characterNames: [],
        pendingCharacterName: null,
        pendingCharacterForce: false,
        conflictCharacterId: null,
        conflictCharacterName: null,
        title: null,
        // 画像に添えられた文章は確定タイトルにはせず、
        // 入力フォームへの候補（事前入力）としてだけ保持する
        titleCandidate: null,
        description: '',
        author: null,
        authorOptions: [],
        tagIds: [],
        tagNames: [],
        pendingTagName: null,
        timer: null
    };

    registrations.set(userId, registration);
    touchRegistration(registration);

    return registration;
};

const regButton = (registration, action, label, style) =>
    new ButtonBuilder()
        .setCustomId(`reg_${registration.token}_${action}`)
        .setLabel(label)
        .setStyle(style);

const regCancelRow = (registration) =>
    new ActionRowBuilder().addComponents(
        regButton(
            registration,
            'cancel',
            'キャンセル',
            ButtonStyle.Secondary
        )
    );

const registrationImagePrompt = (registration) => ({
    content:
        '作品登録を開始します。🎨\n' +
        'まず、登録したい画像を添付して送ってください。\n' +
        '（画像と一緒に「しの、登録して」と送っても大丈夫ですよ）',
    components: [regCancelRow(registration)]
});

const registrationTypePrompt = (registration) => ({
    content:
        '画像を受け取りました。\n' +
        (registration.titleCandidate
            ? `画像に添えられた「${registration.titleCandidate}」は、` +
              '作品のタイトルの候補として入力フォームに入れて' +
              'おきますね。確定ではないので、フォームで確認・' +
              '修正してください。\n'
            : '') +
        'この作品はオリジナルですか？ファンアートですか？',
    components: [
        new ActionRowBuilder().addComponents(
            regButton(
                registration,
                'type_original',
                '🎨 オリジナル',
                ButtonStyle.Primary
            ),
            regButton(
                registration,
                'type_fanart',
                '📚 ファンアート',
                ButtonStyle.Primary
            ),
            regButton(
                registration,
                'cancel',
                'キャンセル',
                ButtonStyle.Secondary
            )
        )
    ]
});

// プルダウンは最大25件まで。よく使われている順（直近の作品順）に並べる
const sortByRecentUse = async (items, getIds) => {
    const artworks = await loadArtworks();
    const latestUse = new Map();

    for (const artwork of artworks) {
        const time = Date.parse(artwork.createdAt) || 0;

        for (const id of getIds(artwork)) {
            if (time > (latestUse.get(id) || 0)) {
                latestUse.set(id, time);
            }
        }
    }

    return [...items].sort((a, b) =>
        (latestUse.get(b.id) || 0) - (latestUse.get(a.id) || 0) ||
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
};

const truncateOption = (text, max = 100) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;

const registrationRelatedWorkPrompt = async (registration) => {
    const relatedWorks = await sortByRecentUse(
        await loadRelatedWorks(),
        artwork => artwork.relatedWorkIds || []
    );
    const shown = relatedWorks.slice(0, 23);

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`reg_${registration.token}_related`)
        .setPlaceholder('元ネタを選んでください（スキップもできます）')
        .addOptions([
            {
                label: 'スキップ（元ネタなし）',
                description: 'あとから関連付けることもできます',
                value: 'skip'
            },
            {
                label: '新しい元ネタを登録する',
                description: '名前をチャットで入力します',
                value: 'new'
            },
            ...shown.map(relatedWork => ({
                label: truncateOption(relatedWork.name),
                description: '登録済みの元ネタ',
                value: relatedWork.id
            }))
        ]);

    return {
        content:
            'ファンアートですね。📚\n' +
            '元ネタを選んでください。分からなければスキップで大丈夫ですよ。' +
            (relatedWorks.length > shown.length
                ? `\n※元ネタが多いため、よく使われている${shown.length}件` +
                  'を表示しています。'
                : ''),
        components: [
            new ActionRowBuilder().addComponents(menu),
            regCancelRow(registration)
        ]
    };
};

const registrationCharacterPrompt = async (registration) => {
    let characters = [];

    if (registration.relatedWorkId) {
        characters = await sortByRecentUse(
            await getCharactersByRelatedWork(registration.relatedWorkId),
            artwork => artwork.characterIds || []
        );
    }

    const shown = characters.slice(0, 23);

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`reg_${registration.token}_characters`)
        .setPlaceholder('キャラクターを選んでください（複数選択・スキップ可）')
        .setMinValues(1)
        .setMaxValues(shown.length + 2)
        .addOptions([
            {
                label: 'スキップ（キャラクターなし）',
                description: 'あとから追加することもできます',
                value: 'skip'
            },
            {
                label: '新しいキャラクターを登録する',
                description: '名前をチャットで入力します',
                value: 'new'
            },
            ...shown.map(character => ({
                label: truncateOption(character.name),
                description: truncateOption(
                    (character.aliases || []).length > 0
                        ? `別名：${character.aliases.join('、')}`
                        : '登録済みのキャラクター'
                ),
                value: character.id
            }))
        ]);

    const workName =
        registration.relatedWorkName ||
        registration.pendingRelatedWorkName;

    return {
        content:
            (workName
                ? `元ネタ「${workName}」ですね。\n`
                : '') +
            '描かれているキャラクターを選んでください。' +
            '複数選べますし、スキップでも大丈夫ですよ。' +
            (characters.length > shown.length
                ? `\n※キャラクターが多いため、よく使われている` +
                  `${shown.length}件を表示しています。`
                : ''),
        components: [
            new ActionRowBuilder().addComponents(menu),
            regCancelRow(registration)
        ]
    };
};

// タイトル・紹介文の入力フォーム（モーダル）
const registrationTitleModal = (registration) =>
    new ModalBuilder()
        .setCustomId(`reg_${registration.token}_titlemodal`)
        .setTitle('作品のタイトルと紹介文')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('title')
                    .setLabel('タイトル（必須）')
                    .setStyle(TextInputStyle.Short)
                    .setMaxLength(100)
                    .setRequired(true)
                    .setValue(
                        registration.title ||
                        registration.titleCandidate ||
                        ''
                    )
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('description')
                    .setLabel('紹介文（空欄でもOK）')
                    .setStyle(TextInputStyle.Paragraph)
                    .setMaxLength(1000)
                    .setRequired(false)
                    .setValue(registration.description || '')
            )
        );

const registrationTitlePrompt = (registration) => ({
    content:
        '次に、タイトルと紹介文を入力してください。\n' +
        '下のボタンを押すと入力フォームが開きます。',
    components: [
        new ActionRowBuilder().addComponents(
            regButton(
                registration,
                'opentitle',
                '✏️ タイトル・紹介文を入力する',
                ButtonStyle.Primary
            ),
            regButton(
                registration,
                'cancel',
                'キャンセル',
                ButtonStyle.Secondary
            )
        )
    ]
});

const registrationAuthorPrompt = async (registration) => {
    const authors = await getAuthors();
    registration.authorOptions = authors.slice(0, 23);

    return {
        content:
            `作品のタイトル「${registration.title}」を` +
            '受け付けました。\n\n' +
            '次に、この作品の作者を選んでください。',
        components: [
            createAuthorMenu(
                registration.userId,
                registration.authorOptions,
                registration.token
            ),
            regCancelRow(registration)
        ]
    };
};

const registrationTagPrompt = async (registration) => {
    const autoTagName = registrationTypeLabel(registration);
    const tags = (await sortByRecentUse(
        await loadTags(),
        artwork => artwork.tagIds || []
    )).filter(tag =>
        normalizeName(tag.name) !== normalizeName('オリジナル') &&
        normalizeName(tag.name) !== normalizeName('ファンアート')
    );
    const shown = tags.slice(0, 23);

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`reg_${registration.token}_tags`)
        .setPlaceholder('タグを選んでください（複数選択・スキップ可）')
        .setMinValues(1)
        .setMaxValues(shown.length + 2)
        .addOptions([
            {
                label: 'スキップ（タグなし）',
                description: `「${autoTagName}」タグだけ自動で付きます`,
                value: 'skip'
            },
            {
                label: '新しいタグを登録する',
                description: '名前をチャットで入力します',
                value: 'new'
            },
            ...shown.map(tag => ({
                label: truncateOption(tag.name),
                description: '登録済みのタグ',
                value: tag.id
            }))
        ]);

    return {
        content:
            `作者「${registration.author}」ですね。\n` +
            '最後にタグを選んでください。複数選べますし、' +
            `スキップでも大丈夫ですよ。\n` +
            `※「${autoTagName}」タグは自動で付きます。` +
            (tags.length > shown.length
                ? `\n※タグが多いため、よく使われている${shown.length}件` +
                  'を表示しています。'
                : ''),
        components: [
            new ActionRowBuilder().addComponents(menu),
            regCancelRow(registration)
        ]
    };
};

const registrationSummaryText = (registration) => {
    const relatedWorkName =
        registration.relatedWorkName ||
        registration.pendingRelatedWorkName;
    const characterNames = [
        ...registration.characterNames,
        ...(registration.pendingCharacterName
            ? [registration.pendingCharacterName]
            : [])
    ];
    const tagNames = [
        registrationTypeLabel(registration),
        ...registration.tagNames,
        ...(registration.pendingTagName
            ? [registration.pendingTagName]
            : [])
    ];

    return (
        'この内容で登録しますか？🎨\n\n' +
        `**タイトル：** ${registration.title}\n` +
        `**種別：** ${registrationTypeLabel(registration)}\n` +
        `**作者：** ${registration.author}\n` +
        `📚 **元ネタ：** ${relatedWorkName || 'なし'}\n` +
        `👤 **キャラクター：** ${characterNames.join('、') || 'なし'}\n` +
        `🏷️ **タグ：** ${tagNames.join('、')}\n` +
        `📝 **紹介文：**\n${registration.description || '（なし）'}`
    );
};

const registrationConfirmPrompt = (registration) => ({
    content: registrationSummaryText(registration),
    components: [
        new ActionRowBuilder().addComponents(
            regButton(
                registration,
                'confirm',
                '✅ 登録する',
                ButtonStyle.Primary
            ),
            regButton(
                registration,
                'restart',
                '最初からやり直す',
                ButtonStyle.Secondary
            ),
            regButton(
                registration,
                'cancel',
                'キャンセル',
                ButtonStyle.Secondary
            )
        )
    ],
    files: registration.imageBuffer
        ? [{
            attachment: registration.imageBuffer,
            name: `preview${registration.imageExtension}`
        }]
        : []
});

// 登録途中の段階に応じた画面をもう一度出す。
// チャットに文章を送ってしまった場合などに、迷子にならないようにする。
const registrationStagePrompt = async (registration) => {
    switch (registration.stage) {
        case 'type':
            return registrationTypePrompt(registration);
        case 'relatedWork':
            return registrationRelatedWorkPrompt(registration);
        case 'characters':
            return registrationCharacterPrompt(registration);
        case 'title':
            return registrationTitlePrompt(registration);
        case 'author':
            return registrationAuthorPrompt(registration);
        case 'tags':
            return registrationTagPrompt(registration);
        case 'confirm':
            return registrationConfirmPrompt(registration);
        default:
            return {
                content:
                    '作品登録の途中ですよ。\n' +
                    '上のボタンやプルダウンから選んでくださいね。',
                components: [regCancelRow(registration)]
            };
    }
};

// 確認画面で「登録する」を押したときに初めて保存する。
// 新しい元ネタ・キャラクター・タグと、種別タグ（自動付与）もここで作る。
const finalizeRegistration = async (registration, user) => {
    let relatedWorkId = registration.relatedWorkId;
    let relatedWorkName = registration.relatedWorkName;

    if (registration.pendingRelatedWorkName) {
        const result = await createRelatedWork(
            registration.pendingRelatedWorkName
        );

        const relatedWork = result.created
            ? result.relatedWork
            : result.matches[0];

        relatedWorkId = relatedWork.id;
        relatedWorkName = relatedWork.name;
    }

    const characterIds = [...registration.characterIds];
    const characterNames = [...registration.characterNames];

    if (registration.pendingCharacterName) {
        const result = await createCharacter(
            registration.pendingCharacterName,
            relatedWorkId ? [relatedWorkId] : []
        );

        if (!result.created) {
            const error = new Error('character-conflict');
            error.matches = result.matches;
            throw error;
        }

        characterIds.push(result.character.id);
        characterNames.push(result.character.name);
    }

    const tagIds = [];
    const tagNames = [];

    const autoTagResult = await createTag(
        registrationTypeLabel(registration)
    );
    const autoTag = autoTagResult.created
        ? autoTagResult.tag
        : autoTagResult.matches[0];
    tagIds.push(autoTag.id);
    tagNames.push(autoTag.name);

    for (const tagId of registration.tagIds) {
        if (!tagIds.includes(tagId)) {
            tagIds.push(tagId);
        }
    }
    tagNames.push(...registration.tagNames);

    if (registration.pendingTagName) {
        const result = await createTag(registration.pendingTagName);
        const tag = result.created ? result.tag : result.matches[0];

        if (!tagIds.includes(tag.id)) {
            tagIds.push(tag.id);
            tagNames.push(tag.name);
        }
    }

    // 画像ファイルを保存する（ここまではメモリ上にだけあった）
    await fs.mkdir(UPLOAD_DIR, { recursive: true });

    const fileName =
        `${randomUUID()}${registration.imageExtension}`;

    await fs.writeFile(
        path.join(UPLOAD_DIR, fileName),
        registration.imageBuffer
    );

    registration.imageFile = fileName;
    registration.relatedWorkIds = relatedWorkId ? [relatedWorkId] : [];
    registration.characterIds = characterIds;
    registration.tagIds = tagIds;

    try {
        const result = await saveArtwork(
            registration,
            registration.author,
            user
        );

        return {
            ...result,
            relatedWorkName: relatedWorkName,
            characterNames: characterNames,
            tagNames: tagNames
        };
    } catch (error) {
        // 作品保存に失敗したら、保存した画像ファイルだけ残らないようにする
        await fs.unlink(path.join(UPLOAD_DIR, fileName))
            .catch(() => {});
        registration.imageFile = null;
        throw error;
    }
};

const registrationCompletionText = (registration, result) =>
    pickShinoLine(SHINO_REGISTRATION_DONE) + '\n\n' +
    `タイトル：${result.artwork.title}\n` +
    `種別：${registrationTypeLabel(registration)}\n` +
    `作者：${result.artwork.author}\n` +
    `📚 元ネタ：${result.relatedWorkName || 'なし'}\n` +
    `👤 キャラクター：${result.characterNames.join('、') || 'なし'}\n` +
    `🏷️ タグ：${result.tagNames.join('、')}\n` +
    `登録者：${result.artwork.registeredBy}\n` +
    `登録番号：${result.number}`;

// 画像メッセージを受け取り、種別選択へ進む
const handleRegistrationImage = async (message, registration) => {
    const attachment = message.attachments.first();

    if (!attachment) {
        await message.reply({
            content: '画像を添付して送ってください。',
            components: [regCancelRow(registration)]
        });
        return;
    }

    if (!attachment.contentType?.startsWith('image/')) {
        await message.reply('画像ファイルを送ってください。');
        return;
    }

    if (attachment.size > 10 * 1024 * 1024) {
        await message.reply('画像は10MB以下にしてください。');
        return;
    }

    const extensions = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp'
    };

    const extension = extensions[attachment.contentType];

    if (!extension) {
        await message.reply('PNG、JPG、GIF、WEBP形式に対応しています。');
        return;
    }

    try {
        const response = await fetch(attachment.url);

        if (!response.ok) {
            throw new Error('画像の取得に失敗しました');
        }

        // 確認画面で確定するまではファイルに保存しない
        registration.imageBuffer = Buffer.from(
            await response.arrayBuffer()
        );
        registration.imageExtension = extension;

        // 画像に添えられた文章は、勝手に作品のタイトルとして
        // 確定しない。登録開始の言い方（「しの、登録して」など）を
        // 除いた残りがあれば、タイトル候補として入力フォームに
        // 事前入力し、フォーム送信時に確認・修正してもらう。
        const accompanyingRaw =
            extractShinoCommand(
                message.content.trim().replace(/^!register\s*/, ''),
                client.user && client.user.id
            ) ?? message.content.trim().replace(/^!register\s*/, '');

        // 登録開始の言い方だけならタイトル候補にしない。
        // それ以外は、添えられた文章をそのまま候補にする。
        const accompanyingText =
            REGISTRATION_START_PATTERN.test(
                normalizeCommandText(accompanyingRaw)
            )
                ? ''
                : accompanyingRaw.trim();

        registration.titleCandidate =
            accompanyingText && accompanyingText.length <= 100
                ? accompanyingText
                : null;
        registration.stage = 'type';
        touchRegistration(registration);

        await message.reply(registrationTypePrompt(registration));
    } catch (error) {
        console.error(error);
        await message.reply(
            '画像の取得に失敗しました。もう一度試してください。'
        );
    }
};

// ===== 作品詳細からの操作ボタン（直感的UI改善・第4段階） =====
// 詳細表示に「お気に入り／タグを追加／キャラクターを追加／
// 紹介文を編集／コメントする」ボタンを付ける。ボタンには作品IDを
// 埋め込むため、古い詳細メッセージのボタンでも作品を特定できる。
// 押せるのはグループ全員（3人のグループで共有するアーカイブのため）。
// お気に入りは押した人自身のものとして切り替わる。
// 既存の言い方・英語コマンド（!favorite など）も従来通り残す。

// 新しいタグの似た候補確認・タグ追加の途中結果を保持する
const pendingArtworkNewTags = new Map();
const pendingArtworkTagResults = new Map();

// お気に入り一覧を読み込む（ファイルがなければ空として扱う）
const loadFavorites = async () => {
    try {
        const data = await readJsonText(FAVORITES_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

const saveFavorites = async (favorites) => {
    await fs.mkdir(path.dirname(FAVORITES_FILE), {
        recursive: true
    });

    await saveJsonFile(FAVORITES_FILE, favorites);
};

// コメント一覧を読み込む（ファイルがなければ空として扱う）
const loadComments = async () => {
    try {
        const data = await readJsonText(COMMENTS_FILE);
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }

        throw error;
    }
};

const saveComments = async (comments) => {
    await fs.mkdir(path.dirname(COMMENTS_FILE), {
        recursive: true
    });

    await saveJsonFile(COMMENTS_FILE, comments);
};

// 作品詳細の操作ボタン行を作る
// お気に入りボタンは、表示を出した人（または最後に押した人）の
// 状態でラベルを切り替える。押した場合は押した人基準で切り替わる。
const artworkDetailButtons = (artwork, isFavorite, withRandom) => {
    if (!artwork.id) {
        return [];
    }

    const button = (action, label, style) =>
        new ButtonBuilder()
            .setCustomId(`art_${action}_${artwork.id}`)
            .setLabel(label)
            .setStyle(style);

    const secondRow = [
        button(
            'desc',
            '📝 紹介文を編集',
            ButtonStyle.Secondary
        ),
        button(
            'comment',
            '💬 コメントする',
            ButtonStyle.Secondary
        )
    ];

    if (withRandom) {
        secondRow.push(new ButtonBuilder()
            .setCustomId('art_random')
            .setLabel('🎲 もう一度ランダム')
            .setStyle(ButtonStyle.Secondary));
    }

    return [
        new ActionRowBuilder().addComponents(
            button(
                'fav',
                isFavorite
                    ? '⭐ お気に入り解除'
                    : '☆ お気に入り',
                isFavorite
                    ? ButtonStyle.Success
                    : ButtonStyle.Primary
            ),
            button(
                'tags',
                '🏷️ タグを追加',
                ButtonStyle.Secondary
            ),
            button(
                'chars',
                '👤 キャラクターを追加',
                ButtonStyle.Secondary
            )
        ),
        new ActionRowBuilder().addComponents(secondRow)
    ];
};

// 作品詳細の表示ペイロードを作る
// includeFiles が false の場合は画像添付を付けない
// （既存メッセージの更新時に添付をそのまま残すため）。
const buildArtworkDetailPayload = async (
    artwork,
    artworks,
    userId,
    options = {}
) => {
    const number =
        artworks.findIndex(item => item.id === artwork.id) + 1;
    const date =
        new Date(artwork.createdAt).toLocaleString('ja-JP');
    const registeredBy = artwork.registeredBy || '登録者不明';
    const descriptionDisplay = artwork.description
        ? artwork.description
        : '紹介文はまだありません。';

    const comments = await loadComments();
    const artworkComments = comments.filter(
        item => item.artworkId === artwork.id
    );
    const shownComments = artworkComments.slice(-10);

    const commentDisplay = artworkComments.length === 0
        ? 'まだコメントはありません。'
        : shownComments.map((item, index) => {
            const commentDate =
                new Date(item.createdAt).toLocaleString('ja-JP');

            return (
                `**${artworkComments.length - shownComments.length +
                    index + 1}. ${item.userName}**\n` +
                `${item.comment}\n` +
                `投稿日時：${commentDate}`
            );
        }).join('\n\n') +
        (artworkComments.length > shownComments.length
            ? `\n\n※コメントは最新${shownComments.length}件を` +
              '表示しています。'
            : '');

    const artworkTags = await getTagsByArtwork(artwork);
    const tagDisplay =
        artworkTags.map(tag => tag.name).join('、') || 'なし';

    const artworkRelatedWorks =
        await getArtworkRelatedWorks(artwork);
    const relatedWorkDisplay =
        artworkRelatedWorks.map(item => item.name).join('、') ||
        'なし';

    const artworkCharacters =
        await getArtworkCharacters(artwork);
    const characterDisplay =
        artworkCharacters.map(item => item.name).join('、') ||
        'なし';

    const favorites = await loadFavorites();
    const isFavorite = favorites.some(item =>
        item.userId === userId && item.artworkId === artwork.id
    );

    const payload = {
        content:
            `🖼️ **作品詳細：${number}番**\n\n` +
            `**タイトル：** ${artwork.title}\n` +
            `**作者：** ${artwork.author}\n` +
            `**登録者：** ${registeredBy}\n` +
            `**登録日時：** ${date}\n` +
            `📚 **元ネタ：** ${relatedWorkDisplay}\n` +
            `👤 **キャラクター：** ${characterDisplay}\n` +
            `🏷️ **タグ：** ${tagDisplay}\n\n` +
            `📝 **紹介文：**\n${descriptionDisplay}\n\n` +
            `💬 **コメント一覧（${artworkComments.length}件）**\n\n` +
            `${commentDisplay}\n\n` +
            '下のボタンから、お気に入りやタグ追加なども' +
            'できますよ。',
        components: artworkDetailButtons(artwork, isFavorite),
        allowedMentions: { parse: [] }
    };

    if (options.includeFiles !== false && artwork.imageFile) {
        payload.files = [path.join(UPLOAD_DIR, artwork.imageFile)];
    }

    return payload;
};

// 作品一覧から詳細へ飛べるプルダウンを作る（最大25件）
const artworkListSelectRow = (artworks, placeholder) => {
    const shown = artworks.slice(0, 25);

    if (shown.length === 0) {
        return null;
    }

    const menu = new StringSelectMenuBuilder()
        .setCustomId('art_listselect')
        .setPlaceholder(
            placeholder || '作品を選ぶと詳細を表示します'
        )
        .addOptions(shown.map((artwork, index) => ({
            label: truncateOption(
                `${index + 1}. ${artwork.title}`
            ),
            description: truncateOption(
                `作者：${artwork.author || '作者不明'}`
            ),
            value: String(artwork.id)
        })));

    return new ActionRowBuilder().addComponents(menu);
};

// ランダム表示のペイロードを作る（操作ボタン付き）
const buildRandomArtworkPayload = async (userId) => {
    const artworks = await loadArtworks();

    if (artworks.length === 0) {
        return null;
    }

    const artwork = artworks[
        Math.floor(Math.random() * artworks.length)
    ];

    const artworkTags = await getTagsByArtwork(artwork);
    const tagDisplay =
        artworkTags.map(tag => tag.name).join('、') || 'なし';

    const artworkRelatedWorks =
        await getArtworkRelatedWorks(artwork);
    const relatedWorkDisplay =
        artworkRelatedWorks.map(item => item.name).join('、') ||
        'なし';

    const artworkCharacters =
        await getArtworkCharacters(artwork);
    const characterDisplay =
        artworkCharacters.map(item => item.name).join('、') ||
        'なし';

    const favorites = await loadFavorites();
    const isFavorite = favorites.some(item =>
        item.userId === userId && item.artworkId === artwork.id
    );

    const payload = {
        content:
            `🎲 **過去作品を発掘しました**\n\n` +
            `**${artwork.title}**\n` +
            `作者：${artwork.author}\n` +
            `📚 元ネタ：${relatedWorkDisplay}\n` +
            `👤 キャラクター：${characterDisplay}\n` +
            `🏷️ タグ：${tagDisplay}`,
        components: artworkDetailButtons(
            artwork,
            isFavorite,
            true
        ),
        allowedMentions: { parse: [] }
    };

    if (artwork.imageFile) {
        payload.files = [path.join(UPLOAD_DIR, artwork.imageFile)];
    }

    return payload;
};

// 詳細に戻るボタン行（操作結果の表示に付ける）
const artworkDetailReturnRow = (artwork) =>
    new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`art_detail_${artwork.id}`)
            .setLabel('🖼️ 作品詳細を見る')
            .setStyle(ButtonStyle.Primary)
    );

// タグ追加のプルダウン画面を作る
const artworkTagSelectPayload = async (artwork) => {
    const tags = await sortByRecentUse(
        await loadTags(),
        item => item.tagIds || []
    );
    const shown = tags.slice(0, 24);
    const attachedIds = artwork.tagIds || [];

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`art_tagsel_${artwork.id}`)
        .setPlaceholder('追加するタグを選んでください（複数選択可）')
        .setMinValues(1)
        .setMaxValues(shown.length + 1)
        .addOptions([
            {
                label: '新しいタグを登録する',
                description: '名前を入力フォームで入力します',
                value: 'new'
            },
            ...shown.map(tag => ({
                label: truncateOption(tag.name),
                description: attachedIds.includes(tag.id)
                    ? 'すでに付いています'
                    : '登録済みのタグ',
                value: tag.id
            }))
        ]);

    return {
        content:
            `🏷️ 作品「${artwork.title}」に追加するタグを` +
            '選んでください。複数選べますよ。' +
            (tags.length > shown.length
                ? `\n※タグが多いため、よく使われている` +
                  `${shown.length}件を表示しています。`
                : ''),
        components: [
            new ActionRowBuilder().addComponents(menu),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`art_cancelprompt_${artwork.id}`)
                    .setLabel('キャンセル')
                    .setStyle(ButtonStyle.Secondary)
            )
        ]
    };
};

// キャラクター追加のプルダウン画面を作る
const artworkCharacterSelectPayload = async (artwork) => {
    const characters = await sortByRecentUse(
        await loadCharacters(),
        item => item.characterIds || []
    );
    const shown = characters.slice(0, 25);
    const relatedWorks = await loadRelatedWorks();
    const attachedIds = artwork.characterIds || [];

    if (shown.length === 0) {
        return {
            content:
                '登録済みのキャラクターがまだありません。\n' +
                '「しの、キャラクター『○○』を登録して」で' +
                '先に登録してくださいね。',
            components: [artworkDetailReturnRow(artwork)]
        };
    }

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`art_charsel_${artwork.id}`)
        .setPlaceholder(
            '追加するキャラクターを選んでください（複数選択可）'
        )
        .setMinValues(1)
        .setMaxValues(shown.length)
        .addOptions(shown.map(character => {
            const workNames = (character.relatedWorkIds || [])
                .map(id => relatedWorks.find(
                    work => work.id === id
                ))
                .filter(work => work)
                .map(work => work.name)
                .join('、');

            return {
                label: truncateOption(character.name),
                description: truncateOption(
                    attachedIds.includes(character.id)
                        ? 'すでに付いています'
                        : `元ネタ：${workNames || '未設定'}`
                ),
                value: character.id
            };
        }));

    return {
        content:
            `👤 作品「${artwork.title}」に追加する` +
            'キャラクターを選んでください。複数選べますよ。' +
            (characters.length > shown.length
                ? `\n※キャラクターが多いため、よく使われている` +
                  `${shown.length}件を表示しています。`
                : ''),
        components: [
            new ActionRowBuilder().addComponents(menu),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`art_cancelprompt_${artwork.id}`)
                    .setLabel('キャンセル')
                    .setStyle(ButtonStyle.Secondary)
            )
        ]
    };
};

// 紹介文編集の入力フォーム
const artworkDescriptionModal = (artwork) =>
    new ModalBuilder()
        .setCustomId(`art_descmodal_${artwork.id}`)
        .setTitle('紹介文を編集')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('description')
                    .setLabel('紹介文')
                    .setStyle(TextInputStyle.Paragraph)
                    .setMaxLength(1000)
                    .setRequired(true)
                    .setValue(artwork.description || '')
            )
        );

// コメント投稿の入力フォーム
const artworkCommentModal = (artwork) =>
    new ModalBuilder()
        .setCustomId(`art_commentmodal_${artwork.id}`)
        .setTitle('作品にコメント')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('comment')
                    .setLabel('コメント')
                    .setStyle(TextInputStyle.Paragraph)
                    .setMaxLength(1000)
                    .setRequired(true)
                    .setValue('')
            )
        );

// 新しいタグ名の入力フォーム
const artworkNewTagModal = (artwork) =>
    new ModalBuilder()
        .setCustomId(`art_newtagmodal_${artwork.id}`)
        .setTitle('新しいタグを登録')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('tagname')
                    .setLabel('タグの名前')
                    .setStyle(TextInputStyle.Short)
                    .setMaxLength(100)
                    .setRequired(true)
                    .setValue('')
            )
        );


// 候補選択・確認・入力の待機中かどうか
// 待機中の返信を邪魔しないよう、聞き取れなかった場合の案内は出さない。
const hasPendingInteraction = (userId) => {
    const pendingMaps = [
        registrations,
        titleEdits,
        descriptionEdits,
        authorEdits,
        characterRegistrations,
        characterDetailSelections,
        characterArtworkSelections,
        characterRenameSelections,
        characterAliasAddSelections,
        characterAliasRemoveSelections,
        characterDeleteSelections,
        characterDeleteConfirmations,
        artworkCharacterAddSelections,
        artworkCharacterRemoveSelections,
        tagRegistrationConfirmations,
        artworkTagSelections,
        artworkTagConfirmations,
        tagRenameConfirmations,
        tagDeleteConfirmations
    ];

    return pendingMaps.some(map => map.has(userId));
};

// Discord接続
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// 起動時
client.once('clientReady', async () => {
    // 起動時に現在のデータをバックアップしておく
    const made = await backupAllDataFiles();
    if (made.length > 0) {
        console.log(`データのバックアップを作成しました（${made.length}件）`);
    }
    console.log('================================');
    console.log(' ART MEMORY BOT');
    console.log(` ログイン成功！: ${client.user.tag}`);
    console.log('================================');
});

// メッセージを受け取ったとき
// 候補選択・確認ボタンからも、文字返信と同じ処理を通すため
// 名前付き関数にしている。
const handleMessage = async (message) => {

    if (message.author.bot) return;

    console.log('受信したメッセージ:', message.content);

    const userId = message.author.id;

    // キャラクター登録の元ネタ入力待ち
const characterRegistration = characterRegistrations.get(userId);

if (characterRegistration) {

        // 既存キャラクターの選択待ち
    if (characterRegistration.step === 'selectCharacter') {
        const answer = message.content.trim();

        // 別人として新規登録する場合
        if (
            answer === '別人として登録' ||
            answer === '別人'
        ) {
            const result = await createCharacter(
                characterRegistration.name,
                [characterRegistration.relatedWorkId]
            );

            if (!result.created) {
                await message.reply(
                    'この元ネタには同じ名前のキャラクターが既に登録されています。\n' +
                    '既存の候補から選択してくださいね。'
                );
                return;
            }

            characterRegistrations.delete(userId);

            await message.reply(
                `別のキャラクターとして登録しました。\n\n` +
                `👤 名前：${result.character.name}\n` +
                `🆔 ID：${result.character.id}`
            );

            return;
        }

        // 番号で既存キャラクターを選択
        const selectedNumber = parseSelectionNumber(answer);

        if (
            !Number.isInteger(selectedNumber) ||
            selectedNumber < 1 ||
            selectedNumber > characterRegistration.candidates.length
        ) {
            await message.reply(
                '候補の番号、または「別人として登録」と返信してくださいね。'
            );
            return;
        }

        const selectedCharacter =
            characterRegistration.candidates[selectedNumber - 1];

        const result = await addRelatedWorkToCharacter(
            selectedCharacter.id,
            characterRegistration.relatedWorkId
        );

        characterRegistrations.delete(userId);

        if (!result.added) {
            await message.reply(
                `「${result.character.name}」には、既にその元ネタが関連付けられています。`
            );
            return;
        }

        await message.reply(
            `既存のキャラクターに元ネタを追加しました。\n\n` +
            `👤 名前：${result.character.name}\n` +
            `📚 追加した元ネタ：${result.relatedWork.name}`
        );

        return;
    }
    
    const relatedWorkName = message.content.trim();

    if (!relatedWorkName || relatedWorkName.length > 100) {
        await message.reply(
            '元ネタの名前は1文字以上、100文字以内でお願いしますね。'
        );
        return;
    }

    const matches = await findRelatedWorks(relatedWorkName);

    if (matches.length === 0) {
        await message.reply(
            `「${relatedWorkName}」という元ネタは見つかりませんでした。\n` +
            'もう一度、登録済みの元ネタ名を教えてくださいね。'
        );
        return;
    }

    if (matches.length > 1) {
        const candidates = matches
            .map(work => `・${work.name}`)
            .join('\n');

        await message.reply(
            `複数の元ネタが見つかりました。\n\n${candidates}\n\n` +
            'どの元ネタか、正式名称でもう一度教えてくださいね。'
        );
        return;
    }

    const relatedWork = matches[0];
const characterName = characterRegistration.name;

// 同じ名前のキャラクターを検索
const characterMatches = await findCharacters(characterName);

if (characterMatches.length === 0) {
    const result = await createCharacter(
        characterName,
        [relatedWork.id]
    );

    if (!result.created) {
        await message.reply(
            '既存のキャラクターと一致する可能性があります。\n' +
            '登録をいったん保留しますね。'
        );
        return;
    }

    characterRegistrations.delete(userId);

    await message.reply(
        `キャラクターを登録しました。\n\n` +
        `👤 名前：${result.character.name}\n` +
        `📚 元ネタ：${relatedWork.name}\n` +
        `🆔 ID：${result.character.id}`
    );

    return;
}

// 同名キャラクターが存在する場合
const candidates = [];

for (const [index, character] of characterMatches.entries()) {
    const works = await getRelatedWorksByCharacter(character.id);

    candidates.push(
    `${index + 1}. ${character.name}\n` +
        `  元ネタ：${works.map(work => work.name).join('、') || '未設定'}\n` +
        `  ID：${character.id}`
    );
}

characterRegistrations.set(userId, {
    name: characterName,
    relatedWorkId: relatedWork.id,
    candidates: characterMatches.map(character => ({
        id: character.id,
        name: character.name
    })),
    step: 'selectCharacter'
});

await message.reply(createChoicePayload(
    userId,
    `「${characterName}」と同じ名前のキャラクターが見つかりました。\n\n` +
    `${candidates.join('\n\n')}\n\n` +
    '同じキャラクターなら番号を、新しい別人なら「別人として登録」と返信してくださいね。',
    [
        ...candidateLabels(candidates).map((label, index) => ({
            label: `${index + 1}. ${label}`,
            answer: String(index + 1)
        })),
        {
            label: '別人として登録',
            answer: '別人として登録',
            style: ButtonStyle.Secondary
        }
    ],
    characterRegistrations
));
return;
}

    // キャラクター詳細の候補選択待ち
    const characterDetailSelection =
        characterDetailSelections.get(userId);

    if (characterDetailSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterDetailSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {

            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterDetailSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterDetailSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterDetailSelection
                    .candidates[selectedNumber - 1];

            characterDetailSelections.delete(userId);

            try {
                const details = await getCharacterDetails(
                    selectedCharacter.id
                );

                await message.reply(
                    formatCharacterDetailMessage(details)
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの詳細取得に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター関連作品の候補選択待ち
    const characterArtworkSelection =
        characterArtworkSelections.get(userId);

    if (characterArtworkSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterArtworkSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {

            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterArtworkSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterArtworkSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterArtworkSelection
                    .candidates[selectedNumber - 1];

            characterArtworkSelections.delete(userId);

            try {
                const artworks = await getArtworksByCharacter(
                    selectedCharacter.id
                );

                await message.reply(
                    formatCharacterArtworksMessage(
                        selectedCharacter,
                        artworks
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    '関連作品一覧の取得に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター名変更の候補選択待ち
    const characterRenameSelection =
        characterRenameSelections.get(userId);

    if (characterRenameSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterRenameSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {

            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterRenameSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterRenameSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterRenameSelection
                    .candidates[selectedNumber - 1];

            characterRenameSelections.delete(userId);

            try {
                await message.reply(
                    await executeCharacterRename(
                        selectedCharacter,
                        characterRenameSelection.newName
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの名前変更に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター別名追加の候補選択待ち
    const characterAliasAddSelection =
        characterAliasAddSelections.get(userId);

    if (characterAliasAddSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterAliasAddSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {

            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterAliasAddSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterAliasAddSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterAliasAddSelection
                    .candidates[selectedNumber - 1];

            characterAliasAddSelections.delete(userId);

            try {
                await message.reply(
                    await executeCharacterAliasAdd(
                        selectedCharacter,
                        characterAliasAddSelection.alias
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターへの別名追加に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター別名削除の候補選択待ち
    const characterAliasRemoveSelection =
        characterAliasRemoveSelections.get(userId);

    if (characterAliasRemoveSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterAliasRemoveSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {
            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterAliasRemoveSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterAliasRemoveSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterAliasRemoveSelection
                    .candidates[selectedNumber - 1];

            characterAliasRemoveSelections.delete(userId);

            try {
                await message.reply(
                    await executeCharacterAliasRemove(
                        selectedCharacter,
                        characterAliasRemoveSelection.alias
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの別名削除に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター削除の候補選択待ち
    const characterDeleteSelection =
        characterDeleteSelections.get(userId);

    if (characterDeleteSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            characterDeleteSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {
            if (
                selectedNumber < 1 ||
                selectedNumber >
                    characterDeleteSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${characterDeleteSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selectedCharacter =
                characterDeleteSelection
                    .candidates[selectedNumber - 1];

            characterDeleteSelections.delete(userId);

            try {
                await message.reply(
                    await requestCharacterDeleteConfirmation(
                        userId,
                        selectedCharacter
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの削除に失敗しました……。'
                );
            }

            return;
        }
    }

    // キャラクター削除の確認待ち
    const characterDeleteConfirmation =
        characterDeleteConfirmations.get(userId);

    if (characterDeleteConfirmation) {
        const answer = message.content.trim();

        if (
            answer === 'キャンセル' ||
            answer === 'やめる' ||
            answer === 'いいえ'
        ) {
            characterDeleteConfirmations.delete(userId);
            await message.reply(
                '分かりました。削除をキャンセルしますね。'
            );
            return;
        }

        if (answer === '削除する' || answer === 'はい') {
            characterDeleteConfirmations.delete(userId);

            try {
                await message.reply(
                    await executeCharacterDelete(
                        characterDeleteConfirmation
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの削除に失敗しました……。'
                );
            }

            return;
        }

        await message.reply(
            `「${characterDeleteConfirmation.name}」の削除確認中です。\n` +
            '削除する場合は「削除する」、やめる場合は「キャンセル」と送ってくださいね。'
        );
        return;
    }

    // タグ名変更の確認待ち（似たタグがある場合）
    const tagRenameConfirmation =
        tagRenameConfirmations.get(userId);

    if (tagRenameConfirmation) {
        const answer = message.content.trim();

        if (
            answer === 'キャンセル' ||
            answer === 'やめる' ||
            answer === 'いいえ'
        ) {
            tagRenameConfirmations.delete(userId);
            await message.reply(
                '分かりました。タグの名前変更をキャンセルしますね。'
            );
            return;
        }

        if (answer === '変更する' || answer === 'はい') {
            tagRenameConfirmations.delete(userId);

            try {
                await message.reply(
                    await executeTagRename(
                        tagRenameConfirmation,
                        tagRenameConfirmation.newName
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'タグの名前変更に失敗しました……。'
                );
            }

            return;
        }

        await message.reply(
            `「${tagRenameConfirmation.name}」の名前変更確認中です。\n` +
            '変更する場合は「変更する」、やめる場合は「キャンセル」と送ってくださいね。'
        );
        return;
    }

    // タグ削除の確認待ち
    const tagDeleteConfirmation =
        tagDeleteConfirmations.get(userId);

    if (tagDeleteConfirmation) {
        const answer = message.content.trim();

        if (
            answer === 'キャンセル' ||
            answer === 'やめる' ||
            answer === 'いいえ'
        ) {
            tagDeleteConfirmations.delete(userId);
            await message.reply(
                '分かりました。削除をキャンセルしますね。'
            );
            return;
        }

        if (answer === '削除する' || answer === 'はい') {
            tagDeleteConfirmations.delete(userId);

            try {
                await message.reply(
                    await executeTagDelete(tagDeleteConfirmation)
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'タグの削除に失敗しました……。'
                );
            }

            return;
        }

        await message.reply(
            `「${tagDeleteConfirmation.name}」の削除確認中です。\n` +
            '削除する場合は「削除する」、やめる場合は「キャンセル」と送ってくださいね。'
        );
        return;
    }

    // タグ登録の確認待ち（似たタグがある場合）
    const tagRegistrationConfirmation =
        tagRegistrationConfirmations.get(userId);

    if (tagRegistrationConfirmation) {
        const answer = message.content.trim();

        if (
            answer === 'キャンセル' ||
            answer === 'やめる' ||
            answer === 'いいえ'
        ) {
            tagRegistrationConfirmations.delete(userId);
            await message.reply(
                '分かりました。タグの登録をキャンセルしますね。'
            );
            return;
        }

        if (answer === '登録する' || answer === 'はい') {
            tagRegistrationConfirmations.delete(userId);

            try {
                const result = await createTag(
                    tagRegistrationConfirmation.name
                );

                if (!result.created) {
                    await message.reply(
                        `「${tagRegistrationConfirmation.name}」は既に登録されています。`
                    );
                    return;
                }

                await message.reply(
                    `タグを登録しました。\n\n` +
                    `🏷️ 名前：${result.tag.name}\n` +
                    `🆔 ID：${result.tag.id}`
                );
            } catch (error) {
                console.error(error);
                await message.reply('タグの登録に失敗しました……。');
            }

            return;
        }

        await message.reply(
            `「${tagRegistrationConfirmation.name}」の登録確認中です。\n` +
            '登録する場合は「登録する」、やめる場合は「キャンセル」と送ってくださいね。'
        );
        return;
    }

    // 作品へのタグ追加で、未登録タグの登録確認待ち
    const artworkTagConfirmation =
        artworkTagConfirmations.get(userId);

    if (artworkTagConfirmation) {
        const answer = message.content.trim();

        if (
            answer === 'キャンセル' ||
            answer === 'やめる' ||
            answer === 'いいえ'
        ) {
            artworkTagConfirmations.delete(userId);
            await message.reply(
                '分かりました。タグの追加をキャンセルしますね。'
            );
            return;
        }

        if (answer === '登録する' || answer === 'はい') {
            artworkTagConfirmations.delete(userId);

            try {
                for (const tagName of artworkTagConfirmation.tagNames) {
                    await createTag(tagName);
                }

                await message.reply(
                    await executeArtworkTags(
                        userId,
                        artworkTagConfirmation.artwork,
                        artworkTagConfirmation.tagNames,
                        'add'
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    '作品へのタグ追加に失敗しました……。'
                );
            }

            return;
        }

        await message.reply(
            '未登録タグの登録確認中です。\n' +
            '登録する場合は「登録する」、やめる場合は「キャンセル」と送ってくださいね。'
        );
        return;
    }

    // 作品へのタグ追加・解除の候補選択待ち（同名作品の選択）
    const artworkTagSelection = artworkTagSelections.get(userId);

    if (artworkTagSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            artworkTagSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {
            if (
                selectedNumber < 1 ||
                selectedNumber > artworkTagSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${artworkTagSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selected =
                artworkTagSelection.candidates[selectedNumber - 1];

            artworkTagSelections.delete(userId);

            try {
                await message.reply(
                    await executeArtworkTags(
                        userId,
                        selected,
                        artworkTagSelection.tagNames,
                        artworkTagSelection.action
                    )
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    '作品へのタグ追加・解除に失敗しました……。'
                );
            }

            return;
        }
    }

    // 作品へのキャラクター追加の候補選択待ち
    // （同名作品の選択 → 同名キャラクターの選択、の2段階に対応）
    const artworkCharacterAddSelection =
        artworkCharacterAddSelections.get(userId);

    if (artworkCharacterAddSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            artworkCharacterAddSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {
            if (
                selectedNumber < 1 ||
                selectedNumber >
                    artworkCharacterAddSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${artworkCharacterAddSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selected =
                artworkCharacterAddSelection
                    .candidates[selectedNumber - 1];

            artworkCharacterAddSelections.delete(userId);

            try {
                if (
                    artworkCharacterAddSelection.step === 'artwork'
                ) {
                    await message.reply(
                        await continueArtworkCharacterAdd(
                            userId,
                            selected,
                            artworkCharacterAddSelection.characterName
                        )
                    );
                } else {
                    await message.reply(
                        await executeArtworkCharacterAdd(
                            artworkCharacterAddSelection.artwork,
                            selected
                        )
                    );
                }
            } catch (error) {
                console.error(error);
                await message.reply(
                    '作品へのキャラクター追加に失敗しました……。'
                );
            }

            return;
        }
    }

    // 作品からのキャラクター解除の候補選択待ち
    // （同名作品の選択 → 同名キャラクターの選択、の2段階に対応）
    const artworkCharacterRemoveSelection =
        artworkCharacterRemoveSelections.get(userId);

    if (artworkCharacterRemoveSelection) {
        const answer = message.content.trim();

        if (answer === 'キャンセル' || answer === 'やめる') {
            artworkCharacterRemoveSelections.delete(userId);
            await message.reply('分かりました。キャンセルしますね。');
            return;
        }

        const selectedNumber = parseSelectionNumber(answer);

        if (selectedNumber !== null) {
            if (
                selectedNumber < 1 ||
                selectedNumber >
                    artworkCharacterRemoveSelection.candidates.length
            ) {
                await message.reply(
                    `候補は1〜${artworkCharacterRemoveSelection.candidates.length}番です。` +
                    '番号で選んでくださいね。'
                );
                return;
            }

            const selected =
                artworkCharacterRemoveSelection
                    .candidates[selectedNumber - 1];

            artworkCharacterRemoveSelections.delete(userId);

            try {
                if (
                    artworkCharacterRemoveSelection.step === 'artwork'
                ) {
                    await message.reply(
                        await continueArtworkCharacterRemove(
                            userId,
                            selected,
                            artworkCharacterRemoveSelection.characterName
                        )
                    );
                } else {
                    await message.reply(
                        await executeArtworkCharacterRemove(
                            artworkCharacterRemoveSelection.artwork,
                            selected
                        )
                    );
                }
            } catch (error) {
                console.error(error);
                await message.reply(
                    '作品からのキャラクター解除に失敗しました……。'
                );
            }

            return;
        }
    }

    // 作品登録フローの名前入力・キャンセル
    // 他の候補選択・確認の待機処理より後、通常コマンドより先に判定する。
    const activeRegistration = registrations.get(userId);

    if (activeRegistration) {
        const answer = message.content.trim();

        if (answer === '!cancel' || answer === 'キャンセル') {
            cancelRegistration(userId);
            await message.reply(
                '作品登録をキャンセルしました。\n' +
                'また登録したくなったら「しの、登録して」と' +
                '声をかけてくださいね。'
            );
            return;
        }

        // 新しい元ネタ名の入力待ち
        if (activeRegistration.stage === 'newRelatedWork') {
            if (!answer || answer.length > 100) {
                await message.reply(
                    '元ネタの名前は1文字以上、100文字以内で' +
                    'お願いしますね。'
                );
                return;
            }

            try {
                const matches = await findRelatedWorks(answer);

                if (matches.length > 0) {
                    // 同じ名前・別名の元ネタが既にあれば、そちらを使う
                    activeRegistration.relatedWorkId = matches[0].id;
                    activeRegistration.relatedWorkName = matches[0].name;
                    activeRegistration.pendingRelatedWorkName = null;
                } else {
                    // 作成は確認画面で確定したときに行う
                    activeRegistration.relatedWorkId = null;
                    activeRegistration.relatedWorkName = null;
                    activeRegistration.pendingRelatedWorkName =
                        answer.normalize('NFKC').trim()
                            .replace(/\s+/g, ' ');
                }

                activeRegistration.stage = 'characters';
                touchRegistration(activeRegistration);

                await message.reply(
                    await registrationCharacterPrompt(activeRegistration)
                );
            } catch (error) {
                console.error(error);
                await message.reply('元ネタの確認に失敗しました……。');
            }

            return;
        }

        // 新しいキャラクター名の入力待ち
        if (activeRegistration.stage === 'newCharacter') {
            if (!answer || answer.length > 100) {
                await message.reply(
                    'キャラクター名は1文字以上、100文字以内で' +
                    'お願いしますね。'
                );
                return;
            }

            try {
                const matches = await findCharacters(answer);
                const sameWorkMatch = activeRegistration.relatedWorkId
                    ? matches.find(character =>
                        (character.relatedWorkIds || [])
                            .includes(activeRegistration.relatedWorkId))
                    : null;

                if (sameWorkMatch || matches.length > 0) {
                    // 同名キャラクターがいる場合は、勝手に統合せず確認する
                    const conflict = sameWorkMatch || matches[0];
                    activeRegistration.pendingCharacterName =
                        answer.normalize('NFKC').trim()
                            .replace(/\s+/g, ' ');
                    activeRegistration.conflictCharacterId = conflict.id;
                    activeRegistration.conflictCharacterName =
                        conflict.name;
                    activeRegistration.stage = 'characterConflict';
                    touchRegistration(activeRegistration);

                    const buttons = [
                        regButton(
                            activeRegistration,
                            'charuse',
                            `既存の「${conflict.name}」を使う`,
                            ButtonStyle.Primary
                        )
                    ];

                    // 元ネタが決まっている（または新規）場合だけ
                    // 別人として登録できる
                    if (
                        activeRegistration.relatedWorkId ||
                        activeRegistration.pendingRelatedWorkName
                    ) {
                        if (!sameWorkMatch) {
                            buttons.push(regButton(
                                activeRegistration,
                                'charforce',
                                '別人として登録する',
                                ButtonStyle.Secondary
                            ));
                        }
                    }

                    buttons.push(
                        regButton(
                            activeRegistration,
                            'charretry',
                            '名前を入力し直す',
                            ButtonStyle.Secondary
                        ),
                        regButton(
                            activeRegistration,
                            'cancel',
                            'キャンセル',
                            ButtonStyle.Secondary
                        )
                    );

                    await message.reply({
                        content:
                            `「${answer}」というキャラクターは` +
                            '既に登録されています。\n' +
                            '同じキャラクターなら「既存を使う」、' +
                            '同名の別人なら「別人として登録する」を' +
                            '選んでくださいね。',
                        components: [
                            new ActionRowBuilder().addComponents(buttons)
                        ]
                    });
                    return;
                }

                activeRegistration.pendingCharacterName =
                    answer.normalize('NFKC').trim()
                        .replace(/\s+/g, ' ');
                activeRegistration.pendingCharacterForce = false;
                activeRegistration.stage = 'title';
                touchRegistration(activeRegistration);

                await message.reply(
                    registrationTitlePrompt(activeRegistration)
                );
            } catch (error) {
                console.error(error);
                await message.reply(
                    'キャラクターの確認に失敗しました……。'
                );
            }

            return;
        }

        // 新しいタグ名の入力待ち
        if (activeRegistration.stage === 'newTag') {
            if (!answer || answer.length > 50) {
                await message.reply(
                    'タグ名は1文字以上、50文字以内でお願いしますね。'
                );
                return;
            }

            try {
                const matches = await findTags(answer);

                if (matches.length > 0) {
                    if (!activeRegistration.tagIds
                        .includes(matches[0].id)) {
                        activeRegistration.tagIds.push(matches[0].id);
                        activeRegistration.tagNames.push(matches[0].name);
                    }

                    activeRegistration.pendingTagName = null;
                    activeRegistration.stage = 'confirm';
                    touchRegistration(activeRegistration);

                    await message.reply(
                        registrationConfirmPrompt(activeRegistration)
                    );
                    return;
                }

                const similarTags = await findSimilarTags(answer);

                if (similarTags.length > 0) {
                    // 表記揺れ防止のため、似たタグがあれば確認する
                    activeRegistration.pendingTagName =
                        answer.normalize('NFKC').trim()
                            .replace(/\s+/g, ' ');
                    activeRegistration.stage = 'tagSimilarConfirm';
                    touchRegistration(activeRegistration);

                    await message.reply({
                        content:
                            `似たタグが見つかりました。\n\n` +
                            similarTags
                                .map(tag => `・${tag.name}`)
                                .join('\n') +
                            `\n\n「${answer}」を新しいタグとして` +
                            '登録しますか？',
                        components: [
                            new ActionRowBuilder().addComponents(
                                regButton(
                                    activeRegistration,
                                    'tagnewok',
                                    '新しいタグとして登録する',
                                    ButtonStyle.Primary
                                ),
                                regButton(
                                    activeRegistration,
                                    'tagnewback',
                                    'タグ選択に戻る',
                                    ButtonStyle.Secondary
                                ),
                                regButton(
                                    activeRegistration,
                                    'cancel',
                                    'キャンセル',
                                    ButtonStyle.Secondary
                                )
                            )
                        ]
                    });
                    return;
                }

                activeRegistration.pendingTagName =
                    answer.normalize('NFKC').trim()
                        .replace(/\s+/g, ' ');
                activeRegistration.stage = 'confirm';
                touchRegistration(activeRegistration);

                await message.reply(
                    registrationConfirmPrompt(activeRegistration)
                );
            } catch (error) {
                console.error(error);
                await message.reply('タグの確認に失敗しました……。');
            }

            return;
        }

        // 新しい作者名の入力待ち
        if (activeRegistration.stage === 'authorName') {
            if (!answer) {
                await message.reply('作者名を入力してください。');
                return;
            }

            if (answer.length > 100) {
                await message.reply(
                    '作者名は100文字以内でお願いします。'
                );
                return;
            }

            try {
                const authors = await getAuthors();
                const existingAuthor = authors.find(
                    name => name.toLowerCase() === answer.toLowerCase()
                );

                activeRegistration.author = existingAuthor || answer;
                activeRegistration.stage = 'tags';
                touchRegistration(activeRegistration);

                await message.reply(
                    await registrationTagPrompt(activeRegistration)
                );
            } catch (error) {
                console.error(error);
                await message.reply('作者の確認に失敗しました……。');
            }

            return;
        }

        // ボタン・プルダウン・入力フォームで進める段階で
        // チャットに文章を送った場合は、タイトルなどとして
        // 勝手に受け付けず、現在の画面をもう一度出す。
        // 「しの、メニュー」などの呼びかけや英語コマンドは
        // 通常のコマンド処理に任せる。
        if (
            activeRegistration.stage !== 'image' &&
            (answer || message.attachments.first()) &&
            extractShinoCommand(
                message.content,
                client.user && client.user.id
            ) === null &&
            !message.content.startsWith('!')
        ) {
            try {
                const prompt = await registrationStagePrompt(
                    activeRegistration
                );

                await message.reply({
                    ...prompt,
                    content:
                        (activeRegistration.stage === 'title'
                            ? 'チャットで送られた文章は、作品の' +
                              'タイトルとしては受け付けていません。\n' +
                              'タイトルと紹介文は、下のボタンから' +
                              '開く入力フォームで入力してくださいね。\n\n'
                            : '作品登録の途中ですよ。\n' +
                              'チャットの文章では進まないので、' +
                              '下のボタンやプルダウンから選んで' +
                              'くださいね。\n\n') +
                        prompt.content
                });
            } catch (error) {
                console.error(error);
                await message.reply({
                    content:
                        '作品登録の途中ですよ。\n' +
                        '上のボタンやプルダウンから選んでくださいね。' +
                        'やめる場合は下のキャンセルボタンか、' +
                        '「キャンセル」と送ってください。',
                    components: [regCancelRow(activeRegistration)]
                });
            }

            return;
        }
    }

    // 志乃への呼びかけを認識
    // 文頭の呼びかけ（またはbotへのメンション）がある場合だけ
    // 命令として扱う。呼びかけのない通常会話には反応しない。
    const calledCommand = extractShinoCommand(
        message.content,
        client.user && client.user.id
    );
    const shinoMatch = calledCommand !== null;
    let commandText = message.content;

    if (shinoMatch) {
        commandText = normalizeCommandText(calledCommand);
    } else if (!message.content.startsWith('!')) {
        commandText = '';
    } else {
        commandText = normalizeCommandText(message.content);
    }

    console.log('志乃が認識した命令:', commandText);

    // 「」内の名前部分を除いた命令文。
    // 名前に「削除」等が含まれていても、依頼表現と誤判定しないための判定用。
    const commandTextWithoutQuotedNames = commandText.replace(
        /[「『“"].*?[」』”"]/g,
        ''
    );

    // メニュー・ヘルプ表示（直感的UI改善・第1段階）
    // 「」内の名前は判定から除くので、タグ名などが「ヘルプ」でも誤判定しない。
    if (
        /^(?:ちょっと\s*)?(メニュー|ヘルプ|できること|できる事|何ができる|なにができる|使い方)(?:を|は|が)?\s*(?:見せて|教えて|表示して|出して|開いて|開けて|知りたい|ほしい|欲しい|見たい)?(?:の)?[!！?？。．.\s]*$/
            .test(commandTextWithoutQuotedNames.trim())
    ) {
        await message.reply(createMenuMessage(
            pickShinoLine(SHINO_MENU_GREETINGS)
        ));
        return;
    }



    // 作品登録の開始（直感的UI改善・第2段階）
    // 「しの、作品を登録して」「しの、登録して」＋画像で開始できる。
    // タグ・キャラクター・元ネタの登録とは言い方を厳密に分ける。
    if (
        REGISTRATION_START_PATTERN
            .test(commandTextWithoutQuotedNames.trim())
    ) {
        const existing = registrations.get(userId);

        if (existing && existing.stage !== 'image') {
            await message.reply({
                content:
                    '今、作品登録の途中ですよ。\n' +
                    '続きを進めるか、下のボタンでキャンセルして' +
                    'くださいね。',
                components: [regCancelRow(existing)]
            });
            return;
        }

        const registration = existing ||
            startRegistration(userId, message.channel);
        registration.channel = message.channel;
        touchRegistration(registration);

        if (message.attachments.first()) {
            await handleRegistrationImage(message, registration);
        } else {
            await message.reply(registrationImagePrompt(registration));
        }

        return;
    }

// 作品のタイトルを取得する共通処理
const extractArtworkKeyword = (text) => {
    const quotedMatch = text.match(
        /[「『“"](.+?)[」』”"]/
    );

    if (quotedMatch) {
        return quotedMatch[1].trim();
    }

    return null;
};

// タグの名前変更
// キーワード判定は「」の外側だけで行う。
if (
    commandTextWithoutQuotedNames.includes('タグ') &&
    ((commandTextWithoutQuotedNames.includes('名前') &&
        (commandTextWithoutQuotedNames.includes('変更') ||
            commandTextWithoutQuotedNames.includes('変えて'))) ||
        commandTextWithoutQuotedNames.includes('改名'))
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '変更前のタグ名と変更後の名前を、それぞれ「」で囲んで' +
                '教えてくださいね。\n' +
                '例：「しの、タグ『水彩』の名前を『水彩画』に変更して」'
            );
            return;
        }

        const oldName = nameMatches[0][1].trim();
        const newName = nameMatches[1][1].trim();

        if (!newName || newName.length > 50) {
            await message.reply(
                'タグ名は1文字以上、50文字以内でお願いしますね。'
            );
            return;
        }

        const matches = await findTags(oldName);

        if (matches.length === 0) {
            const similarTags = await findSimilarTags(oldName);
            const candidates = similarTags
                .map(tag => `・${tag.name}`)
                .join('\n');

            await message.reply(
                `「${oldName}」というタグは見つかりませんでした……。` +
                (similarTags.length > 0
                    ? `\n\n似たタグが見つかりました。\n\n${candidates}`
                    : '\n「しの、タグ一覧を見せて」で登録済みのタグを' +
                      '確認できますよ。')
            );
            return;
        }

        const tag = matches[0];

        if (normalizeName(tag.name) === normalizeName(newName)) {
            await message.reply(`「${tag.name}」は既にその名前です。`);
            return;
        }

        const duplicates = (await findTags(newName))
            .filter(item => item.id !== tag.id);

        if (duplicates.length > 0) {
            await message.reply(
                `「${newName}」というタグは既に登録されています。\n` +
                '同じ名前のタグが2つできないよう、変更を中止しました。'
            );
            return;
        }

        const similarTags = (await findSimilarTags(newName))
            .filter(item => item.id !== tag.id);

        if (similarTags.length > 0) {
            const candidates = similarTags
                .map(item => `・${item.name}`)
                .join('\n');

            tagRenameConfirmations.set(userId, {
                id: tag.id,
                name: tag.name,
                newName: newName
            });

            await message.reply(createChoicePayload(
                userId,
                `似たタグが見つかりました。\n\n${candidates}\n\n` +
                `「${tag.name}」の名前を「${newName}」に変更しますか？\n` +
                '変更する場合は「変更する」、やめる場合は「キャンセル」と送ってくださいね。',
                confirmationChoices('✏️ 変更する', '変更する'),
                tagRenameConfirmations
            ));
            return;
        }

        await message.reply(await executeTagRename(tag, newName));

    } catch (error) {
        console.error(error);
        await message.reply('タグの名前変更に失敗しました……。');
    }

    return;
}

// タグを削除
// 「作品からタグを外して」と混ざらないよう、作品の指定がない場合のみ。
// キーワード判定は「」の外側だけで行う。
if (
    commandTextWithoutQuotedNames.includes('タグ') &&
    !commandTextWithoutQuotedNames.includes('作品') &&
    (
        commandTextWithoutQuotedNames.includes('削除') ||
        commandTextWithoutQuotedNames.includes('消して')
    )
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '削除するタグ名を「」で囲んで教えてくださいね。\n' +
                '例：「しの、タグ『水彩』を削除して」'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findTags(name);

        if (matches.length === 0) {
            const similarTags = await findSimilarTags(name);
            const candidates = similarTags
                .map(tag => `・${tag.name}`)
                .join('\n');

            await message.reply(
                `「${name}」というタグは見つかりませんでした……。` +
                (similarTags.length > 0
                    ? `\n\n似たタグが見つかりました。\n\n${candidates}`
                    : '\n「しの、タグ一覧を見せて」で登録済みのタグを' +
                      '確認できますよ。')
            );
            return;
        }

        await message.reply(
            await requestTagDeleteConfirmation(userId, matches[0])
        );

    } catch (error) {
        console.error(error);
        await message.reply('タグの削除に失敗しました……。');
    }

    return;
}

// 作品へのタグ追加・解除
// 「タグ『○○』を追加して」はタグ登録の判定にも当てはまるため、
// タグ登録より先に判定する。キーワード判定は「」の外側だけで行う。
// タグは「タグ『水彩』『集合絵』」のように複数指定できる。
if (
    commandTextWithoutQuotedNames.includes('作品') &&
    commandTextWithoutQuotedNames.includes('タグ') &&
    (
        commandTextWithoutQuotedNames.includes('追加') ||
        commandTextWithoutQuotedNames.includes('付けて') ||
        commandTextWithoutQuotedNames.includes('関連付け') ||
        commandTextWithoutQuotedNames.includes('解除') ||
        commandTextWithoutQuotedNames.includes('外して') ||
        commandTextWithoutQuotedNames.includes('取り除いて')
    )
) {
    try {
        const action = (
            commandTextWithoutQuotedNames.includes('解除') ||
            commandTextWithoutQuotedNames.includes('外して') ||
            commandTextWithoutQuotedNames.includes('取り除いて')
        ) ? 'remove' : 'add';

        const artworkLabelMatch = commandText.match(
            /作品\s*[「『“"](.+?)[」』”"]/
        );
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        let artworkName = null;
        let tagNames = [];

        if (artworkLabelMatch) {
            artworkName = artworkLabelMatch[1].trim();
            // 作品のタイトルの「」以外を、すべてタグ名として読む
            tagNames = nameMatches
                .map(match => match[1].trim())
                .filter(name => name !== artworkName);
        } else if (nameMatches.length >= 2) {
            artworkName = nameMatches[0][1].trim();
            tagNames = nameMatches.slice(1)
                .map(match => match[1].trim());
        }

        // 同じタグの重複指定と空・長すぎる名前を除く
        tagNames = [...new Set(tagNames)]
            .filter(name => name && name.length <= 50);

        if (!artworkName || tagNames.length === 0) {
            await message.reply(
                '作品のタイトルとタグ名を、それぞれ「」で囲んで' +
                '教えてくださいね。\n' +
                '例：「しの、作品『○○』にタグ『△△』を追加して」'
            );
            return;
        }

        const artworks = await loadArtworks();
        const normalizedArtworkName = normalizeName(artworkName);
        const artworkMatches = artworks.filter(
            item =>
                normalizeName(item.title || '') ===
                normalizedArtworkName
        );

        if (artworkMatches.length === 0) {
            await message.reply(
                `「${artworkName}」という作品は` +
                '見つかりませんでした……。\n' +
                '作品のタイトルを確認してみてくださいね。'
            );
            return;
        }

        if (artworkMatches.length > 1) {
            const candidates = artworkMatches.map(
                (artwork, index) =>
                    `${index + 1}. **${artwork.title}**\n` +
                    `   作者：${artwork.author || '不明'}`
            );

            artworkTagSelections.set(userId, {
                action: action,
                tagNames: tagNames,
                candidates: artworkMatches.map(artwork => ({
                    id: artwork.id,
                    title: artwork.title
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${artworkName}」という名前の作品が` +
                `複数見つかりました。\n\n${candidates.join('\n\n')}\n\n` +
                (action === 'add'
                    ? 'どの作品にタグを追加しますか？'
                    : 'どの作品からタグを外しますか？') +
                '番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                artworkTagSelections
            ));
            return;
        }

        await message.reply(
            await executeArtworkTags(
                userId,
                artworkMatches[0],
                tagNames,
                action
            )
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            '作品へのタグ追加・解除に失敗しました……。'
        );
    }

    return;
}


// タグ別作品一覧を表示
// 「タグ一覧」「作品一覧」に吸われないよう、それらより先に判定する。
// キーワード判定は「」の外側だけで行う。
// タグは「タグ『水彩』『集合絵』の作品」のように複数指定でき、
// その場合は両方付いた作品だけに絞る。
if (
    commandTextWithoutQuotedNames.includes('タグ別作品一覧') ||
    commandTextWithoutQuotedNames.includes('タグごとの作品') ||
    (
        commandTextWithoutQuotedNames.includes('タグ') &&
        commandTextWithoutQuotedNames.includes('作品') &&
        (
            commandTextWithoutQuotedNames.includes('見せて') ||
            commandTextWithoutQuotedNames.includes('一覧') ||
            commandTextWithoutQuotedNames.includes('教えて') ||
            commandTextWithoutQuotedNames.includes('表示') ||
            commandTextWithoutQuotedNames.includes('検索')
        )
    )
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];
        const tagNames = [...new Set(
            nameMatches.map(match => match[1].trim())
        )].filter(name => name && name.length <= 50);

        // タグ名の指定がない場合は、タグごとにまとめて表示する
        if (tagNames.length === 0) {
            const tags = await getTagList();
            const artworks = await loadArtworks();

            if (tags.length === 0 && artworks.length === 0) {
                await message.reply(
                    'まだタグも作品も登録されていません。\n' +
                    '「しの、タグ『水彩』を登録して」のように登録できますよ。'
                );
                return;
            }

            const groups = [];

            for (const tag of tags.slice(0, 10)) {
                const taggedArtworks = artworks.filter(artwork =>
                    (artwork.tagIds || []).includes(tag.id)
                );

                const titles = taggedArtworks.length > 0
                    ? taggedArtworks
                        .slice(0, 10)
                        .map(artwork => `・${artwork.title}`)
                        .join('\n') +
                        (taggedArtworks.length > 10
                            ? `\n・ほか${taggedArtworks.length - 10}件`
                            : '')
                    : '・まだ作品がありません';

                groups.push(
                    `🏷️ **${tag.name}**（${taggedArtworks.length}件）\n${titles}`
                );
            }

            // タグが付いていない作品も漏らさず表示する
            const tagIds = new Set(tags.map(tag => tag.id));
            const untagged = artworks.filter(artwork =>
                !(artwork.tagIds || []).some(id => tagIds.has(id))
            );

            if (untagged.length > 0) {
                groups.push(
                    `🏷️ **タグ未設定**（${untagged.length}件）\n` +
                    untagged
                        .slice(0, 10)
                        .map(artwork => `・${artwork.title}`)
                        .join('\n') +
                    (untagged.length > 10
                        ? `\n・ほか${untagged.length - 10}件`
                        : '')
                );
            }

            await message.reply(
                `🏷️ **タグ別作品一覧**\n\n` +
                `${groups.join('\n\n')}` +
                (tags.length > 10
                    ? '\n\n※先頭10件のタグを表示しています。' +
                      '特定のタグは「タグ『名前』の作品を見せて」と' +
                      '聞いてくださいね。'
                    : '')
            );
            return;
        }

        const resolvedTags = [];

        for (const tagName of tagNames) {
            const matches = await findTags(tagName);

            if (matches.length === 0) {
                const similarTags = await findSimilarTags(tagName);
                const candidates = similarTags.length > 0
                    ? '\n\n似たタグが見つかりました。\n' +
                      similarTags
                          .slice(0, 10)
                          .map(tag => `・${tag.name}`)
                          .join('\n')
                    : '';

                await message.reply(
                    `「${tagName}」というタグは見つかりませんでした……。` +
                    candidates +
                    '\n「しの、タグ一覧を見せて」で登録済みのタグを' +
                    '確認できますよ。'
                );
                return;
            }

            resolvedTags.push(matches[0]);
        }

        const artworks = await getArtworksByTagIds(
            resolvedTags.map(tag => tag.id)
        );

        await message.reply(
            formatTagArtworksMessage(resolvedTags, artworks)
        );
    } catch (error) {
        console.error(error);
        await message.reply('タグ別作品一覧の取得に失敗しました……。');
    }

    return;
}

// タグを登録
// キーワード判定は引用符の外側だけで行い、名前内の語で誤判定しない
if (
    commandTextWithoutQuotedNames.includes('タグ') &&
    (commandTextWithoutQuotedNames.includes('登録して') ||
        commandTextWithoutQuotedNames.includes('追加して'))
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '登録するタグ名を「」で囲んで教えてくださいね。\n' +
                '例：「しの、タグ『水彩』を登録して」'
            );
            return;
        }

        const name = nameMatch[1].trim();

        if (!name || name.length > 50) {
            await message.reply(
                'タグ名は1文字以上、50文字以内でお願いしますね。'
            );
            return;
        }

        const matches = await findTags(name);

        if (matches.length > 0) {
            await message.reply(
                `「${matches[0].name}」は既に登録されています。`
            );
            return;
        }

        const similarTags = await findSimilarTags(name);

        if (similarTags.length > 0) {
            tagRegistrationConfirmations.set(userId, {
                name: name
            });

            const candidates = similarTags
                .slice(0, 10)
                .map(tag => `・${tag.name}`)
                .join('\n');

            await message.reply(createChoicePayload(
                userId,
                `似たタグが見つかりました。\n\n${candidates}\n\n` +
                `「${name}」を新しいタグとして登録しますか？\n` +
                '登録する場合は「登録する」、やめる場合は「キャンセル」と送ってくださいね。',
                confirmationChoices('🏷️ 登録する', '登録する'),
                tagRegistrationConfirmations
            ));
            return;
        }

        const result = await createTag(name);

        await message.reply(
            `タグを登録しました。\n\n` +
            `🏷️ 名前：${result.tag.name}\n` +
            `🆔 ID：${result.tag.id}`
        );
    } catch (error) {
        console.error(error);
        await message.reply('タグの登録に失敗しました……。');
    }

    return;
}

// タグ一覧を表示
if (
    commandTextWithoutQuotedNames.includes('タグ一覧') ||
    commandTextWithoutQuotedNames.includes('登録済みタグ')
) {
    try {
        const tags = await getTagList();

        if (tags.length === 0) {
            await message.reply(
                'まだタグは登録されていません。\n' +
                '「しの、タグ『水彩』を登録して」のように登録できますよ。'
            );
            return;
        }

        const artworks = await loadArtworks();

        const displayList = tags
            .slice(0, 30)
            .map((tag, index) => {
                const count = artworks.filter(artwork =>
                    (artwork.tagIds || []).includes(tag.id)
                ).length;

                return `${index + 1}. **${tag.name}**（${count}件）`;
            })
            .join('\n');

        await message.reply(
            `🏷️ **登録済みタグ一覧**\n\n${displayList}\n\n` +
            `登録数：${tags.length}件` +
            (tags.length > 30
                ? '\n※先頭30件を表示しています。'
                : '')
        );
    } catch (error) {
        console.error(error);
        await message.reply('タグ一覧の取得に失敗しました……。');
    }

    return;
}

// タグを検索
if (
    commandTextWithoutQuotedNames.includes('タグ') &&
    (commandTextWithoutQuotedNames.includes('検索') ||
        commandTextWithoutQuotedNames.includes('探して') ||
        commandTextWithoutQuotedNames.includes('探す'))
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '検索するタグ名を「」で囲んで教えてくださいね。\n' +
                '例：「しの、タグ『水彩』を検索して」'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await searchTags(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」に一致するタグは見つかりませんでした……。\n` +
                '「しの、タグ一覧を見せて」で登録済みのタグを確認できますよ。'
            );
            return;
        }

        const displayList = matches
            .slice(0, 30)
            .map(tag => `・${tag.name}`)
            .join('\n');

        await message.reply(
            `🔎 「${name}」のタグ検索結果\n\n${displayList}\n\n` +
            `見つかったタグ：${matches.length}件`
        );
    } catch (error) {
        console.error(error);
        await message.reply('タグの検索に失敗しました……。');
    }

    return;
}

// 元ネタ一覧を表示
if (
    commandText.includes('元ネタ一覧') ||
    commandText.includes('登録済み元ネタ')
) {
    try {
        const relatedWorks = await getRelatedWorkList();

        if (relatedWorks.length === 0) {
            await message.reply('まだ元ネタは登録されていません。');
            return;
        }

        const displayList = relatedWorks
            .slice(0, 30)
            .map((work, index) => {
                return `${index + 1}. **${work.name}**`;
            })
            .join('\n');

        await message.reply(
            `📚 **登録済み元ネタ一覧**\n\n` +
            `${displayList}\n\n` +
            `登録数：${relatedWorks.length}件` +
            (relatedWorks.length > 30
                ? '\n※先頭30件を表示しています。'
                : '')
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタ一覧の取得に失敗しました。');
    }

    return;
}


// 元ネタ別キャラクター一覧を表示
// 「キャラクター一覧」より先に判定する（下の全件一覧に吸われないため）
if (
    commandText.includes('キャラクター一覧') &&
    (
        commandText.includes('元ネタ') ||
        /[「『“"].+?[」』”"]\s*のキャラクター一覧/.test(commandText)
    )
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        // 元ネタ名の指定がない場合は、元ネタごとにまとめて表示する
        if (!nameMatch) {
            const relatedWorks = await getRelatedWorkList();

            if (relatedWorks.length === 0) {
                await message.reply('まだ元ネタは登録されていません。');
                return;
            }

            const groups = [];

            for (const work of relatedWorks.slice(0, 10)) {
                const characters = (
                    await getCharactersByRelatedWork(work.id)
                ).sort((a, b) =>
                    a.name.localeCompare(b.name, 'ja')
                );

                const names = characters.length > 0
                    ? characters
                        .slice(0, 10)
                        .map(character => `・${character.name}`)
                        .join('\n') +
                        (characters.length > 10
                            ? `\n・ほか${characters.length - 10}件`
                            : '')
                    : '・まだ登録されていません';

                groups.push(
                    `📚 **${work.name}**（${characters.length}件）\n${names}`
                );
            }

            // 元ネタが未設定のキャラクターも漏らさず表示する
            const workIds = new Set(relatedWorks.map(work => work.id));
            const unassigned = (await loadCharacters())
                .filter(character =>
                    !(character.relatedWorkIds || []).some(
                        id => workIds.has(id)
                    )
                )
                .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

            if (unassigned.length > 0) {
                groups.push(
                    `📚 **元ネタ未設定**（${unassigned.length}件）\n` +
                    unassigned
                        .slice(0, 10)
                        .map(character => `・${character.name}`)
                        .join('\n') +
                    (unassigned.length > 10
                        ? `\n・ほか${unassigned.length - 10}件`
                        : '')
                );
            }

            await message.reply(
                `👤 **元ネタ別キャラクター一覧**\n\n` +
                `${groups.join('\n\n')}` +
                (relatedWorks.length > 10
                    ? '\n\n※先頭10件の元ネタを表示しています。' +
                      '特定の元ネタは「元ネタ名」のキャラクター一覧、' +
                      'と聞いてくださいね。'
                    : '')
            );
            return;
        }

        const relatedWorkName = nameMatch[1].trim();
        const matches = await findRelatedWorks(relatedWorkName);

        if (matches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];
        const characters = (
            await getCharactersByRelatedWork(target.id)
        ).sort((a, b) => a.name.localeCompare(b.name, 'ja'));

        if (characters.length === 0) {
            await message.reply(
                `「${target.name}」のキャラクターはまだ登録されていません。`
            );
            return;
        }

        const displayList = characters
            .slice(0, 30)
            .map((character, index) => {
                const aliases = character.aliases?.length
                    ? character.aliases.join('、')
                    : 'なし';

                return (
                    `${index + 1}. **${character.name}**\n` +
                    `   別名：${aliases}`
                );
            })
            .join('\n\n');

        await message.reply(
            `👤 **${target.name} のキャラクター一覧**\n\n` +
            `${displayList}\n\n` +
            `登録数：${characters.length}件` +
            (characters.length > 30
                ? '\n※先頭30件を表示しています。'
                : '') +
            '\n詳しく知りたい場合は「キャラクター『名前』の詳細を見せて」と聞いてくださいね。'
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタ別キャラクター一覧の取得に失敗しました。');
    }

    return;
}


// キャラクター一覧を表示
if (
    commandText.includes('キャラクター一覧') ||
    commandText.includes('登録済みキャラクター')
) {
    try {
        const characters = await getCharacterList();

        if (characters.length === 0) {
            await message.reply('まだキャラクターは登録されていません。');
            return;
        }

        const displayList = await Promise.all(
            characters.slice(0, 30).map(async (character, index) => {
                const works = await getRelatedWorksByCharacter(character.id);

                const workNames = works.length > 0
                    ? works.map(work => work.name).join('、')
                    : '未設定';

                return (
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${workNames}`
                );
            })
        );

        await message.reply(
            `👤 **登録済みキャラクター一覧**\n\n` +
            `${displayList.join('\n\n')}\n\n` +
            `登録数：${characters.length}件` +
            (characters.length > 30
                ? '\n※先頭30件を表示しています。'
                : '')
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクター一覧の取得に失敗しました。');
    }

    return;
}


// 作品からキャラクターを解除（関連付け解除）
// 追加・キャラクター削除・別名削除の判定と競合しないよう、
// それらより先に判定する。キーワード判定は「」の外側だけで行う
// （作品のタイトル・キャラクター名の中の「解除」「外して」等で
// 誤判定しないため）。「別名」を含む場合は別名削除なので扱わない。
if (
    commandTextWithoutQuotedNames.includes('作品') &&
    (commandTextWithoutQuotedNames.includes('キャラクター') ||
        commandTextWithoutQuotedNames.includes('キャラ')) &&
    (commandTextWithoutQuotedNames.includes('解除') ||
        commandTextWithoutQuotedNames.includes('外して')) &&
    !commandTextWithoutQuotedNames.includes('別名')
) {
    try {
        // 「作品『○○』」「キャラクター『△△』」の形を優先して取り出し、
        // 順序が逆（キャラクター→作品）でも読めるようにする。
        // ラベル付きで取れない場合は「」2つの順（作品→キャラクター）で読む。
        const artworkLabelMatch = commandText.match(
            /作品\s*[「『“"](.+?)[」』”"]/
        );
        const characterLabelMatch = commandText.match(
            /(?:キャラクター|キャラ)\s*[「『“"](.+?)[」』”"]/
        );
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        let artworkName = null;
        let characterName = null;

        if (artworkLabelMatch && characterLabelMatch) {
            artworkName = artworkLabelMatch[1].trim();
            characterName = characterLabelMatch[1].trim();
        } else if (nameMatches.length >= 2) {
            artworkName = nameMatches[0][1].trim();
            characterName = nameMatches[1][1].trim();
        }

        if (!artworkName || !characterName) {
            await message.reply(
                '作品のタイトルとキャラクター名を、それぞれ「」で囲んで' +
                '教えてくださいね。\n' +
                '例：「しの、作品『○○』からキャラクター『△△』を' +
                '解除して」'
            );
            return;
        }

        // 作品は追加時と同じく normalizeName で照合し、
        // 全角・半角や空白の表記揺れも吸収する。
        const artworks = await loadArtworks();
        const normalizedArtworkName = normalizeName(artworkName);
        const artworkMatches = artworks.filter(
            item =>
                normalizeName(item.title || '') ===
                normalizedArtworkName
        );

        if (artworkMatches.length === 0) {
            await message.reply(
                `「${artworkName}」という作品は` +
                '見つかりませんでした……。\n' +
                '作品のタイトルを確認してみてくださいね。'
            );
            return;
        }

        if (artworkMatches.length > 1) {
            const candidates = artworkMatches.map(
                (artwork, index) =>
                    `${index + 1}. **${artwork.title}**\n` +
                    `   作者：${artwork.author || '不明'}`
            );

            artworkCharacterRemoveSelections.set(userId, {
                step: 'artwork',
                characterName: characterName,
                candidates: artworkMatches.map(artwork => ({
                    id: artwork.id,
                    title: artwork.title
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${artworkName}」という名前の作品が` +
                `複数見つかりました。\n\n${candidates.join('\n\n')}\n\n` +
                'どの作品から解除しますか？番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                artworkCharacterRemoveSelections
            ));
            return;
        }

        await message.reply(
            await continueArtworkCharacterRemove(
                userId,
                artworkMatches[0],
                characterName
            )
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            '作品からのキャラクター解除に失敗しました……。'
        );
    }

    return;
}

// 作品にキャラクターを追加（関連付け）
// 「キャラクター『△△』を追加して」はキャラクター登録の判定
// （キャラクター＋追加して）にも当てはまるため、登録・別名追加など
// キャラクター系ハンドラーより先に判定する。
// キーワード判定は「」の外側だけで行う（作品のタイトル・キャラクター名の中の
// 「削除」「別名」「追加」等で誤判定しないため）。「別名」を含む場合は
// 別名追加、「解除」「外して」「削除」「消して」を含む場合は解除系
// なので、ここでは扱わない。
if (
    commandTextWithoutQuotedNames.includes('作品') &&
    (commandTextWithoutQuotedNames.includes('キャラクター') ||
        commandTextWithoutQuotedNames.includes('キャラ')) &&
    (commandTextWithoutQuotedNames.includes('追加') ||
        commandTextWithoutQuotedNames.includes('関連付け')) &&
    !commandTextWithoutQuotedNames.includes('別名') &&
    !commandTextWithoutQuotedNames.includes('解除') &&
    !commandTextWithoutQuotedNames.includes('外して') &&
    !commandTextWithoutQuotedNames.includes('削除') &&
    !commandTextWithoutQuotedNames.includes('消して')
) {
    try {
        // 「作品『○○』」「キャラクター『△△』」の形を優先して取り出し、
        // 順序が逆（キャラクター→作品）でも読めるようにする。
        // ラベル付きで取れない場合は「」2つの順（作品→キャラクター）で読む。
        const artworkLabelMatch = commandText.match(
            /作品\s*[「『“"](.+?)[」』”"]/
        );
        const characterLabelMatch = commandText.match(
            /(?:キャラクター|キャラ)\s*[「『“"](.+?)[」』”"]/
        );
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        let artworkName = null;
        let characterName = null;

        if (artworkLabelMatch && characterLabelMatch) {
            artworkName = artworkLabelMatch[1].trim();
            characterName = characterLabelMatch[1].trim();
        } else if (nameMatches.length >= 2) {
            artworkName = nameMatches[0][1].trim();
            characterName = nameMatches[1][1].trim();
        }

        if (!artworkName || !characterName) {
            await message.reply(
                '作品のタイトルとキャラクター名を、それぞれ「」で囲んで' +
                '教えてくださいね。\n' +
                '例：「しの、作品『○○』にキャラクター『△△』を' +
                '追加して」'
            );
            return;
        }

        // 作品はタイトル完全一致。元ネタ関連付けの toLowerCase 比較より
        // 少し広く、キャラクター検索と同じ normalizeName で
        // 全角・半角や空白の表記揺れも吸収する。
        const artworks = await loadArtworks();
        const normalizedArtworkName = normalizeName(artworkName);
        const artworkMatches = artworks.filter(
            item =>
                normalizeName(item.title || '') ===
                normalizedArtworkName
        );

        if (artworkMatches.length === 0) {
            await message.reply(
                `「${artworkName}」という作品は` +
                '見つかりませんでした……。\n' +
                '作品のタイトルを確認してみてくださいね。'
            );
            return;
        }

        if (artworkMatches.length > 1) {
            const candidates = artworkMatches.map(
                (artwork, index) =>
                    `${index + 1}. **${artwork.title}**\n` +
                    `   作者：${artwork.author || '不明'}`
            );

            artworkCharacterAddSelections.set(userId, {
                step: 'artwork',
                characterName: characterName,
                candidates: artworkMatches.map(artwork => ({
                    id: artwork.id,
                    title: artwork.title
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${artworkName}」という名前の作品が` +
                `複数見つかりました。\n\n${candidates.join('\n\n')}\n\n` +
                'どの作品に追加しますか？番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                artworkCharacterAddSelections
            ));
            return;
        }

        await message.reply(
            await continueArtworkCharacterAdd(
                userId,
                artworkMatches[0],
                characterName
            )
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            '作品へのキャラクター追加に失敗しました……。'
        );
    }

    return;
}

// キャラクターに別名を追加
// キャラクター登録・元ネタ別名追加の判定に吸われないよう、それらより先に判定する
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    commandText.includes('別名') &&
    (commandText.includes('追加') ||
        commandText.includes('登録'))
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                'キャラクター名と追加する別名を、それぞれ「」で囲んで教えてくださいね。\n' +
                '例：「しの、キャラクター『○○』に別名『△△』を追加して」'
            );
            return;
        }

        const characterName = nameMatches[0][1].trim();
        const alias = nameMatches[1][1].trim();

        const matches = await findCharacters(characterName);

        if (matches.length === 0) {
            await message.reply(
                `「${characterName}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}`
                );
            }

            characterAliasAddSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name
                })),
                alias: alias
            });

            await message.reply(createChoicePayload(
                userId,
                `「${characterName}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                `どのキャラクターに別名「${alias}」を追加しますか？` +
                '番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterAliasAddSelections
            ));
            return;
        }

        await message.reply(
            await executeCharacterAliasAdd(matches[0], alias)
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクターへの別名追加に失敗しました……。');
    }

    return;
}

// キャラクターの別名を削除
// 元ネタ別名削除の判定に吸われないよう、それより先に判定する
// 名前・別名の中の「削除」等で誤反応しないよう、
// 「別名」「削除」「消して」は「」の外側だけで判定する
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    commandTextWithoutQuotedNames.includes('別名') &&
    (commandTextWithoutQuotedNames.includes('削除') ||
        commandTextWithoutQuotedNames.includes('消して'))
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                'キャラクター名と削除する別名を、それぞれ「」で囲んで教えてくださいね。\n' +
                '例：「しの、キャラクター『○○』の別名『△△』を削除して」'
            );
            return;
        }

        const characterName = nameMatches[0][1].trim();
        const alias = nameMatches[1][1].trim();

        const matches = await findCharacters(characterName);

        if (matches.length === 0) {
            await message.reply(
                `「${characterName}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}\n` +
                    `   別名：${(character.aliases || []).join('、') || 'なし'}`
                );
            }

            characterAliasRemoveSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name,
                    aliases: character.aliases || []
                })),
                alias: alias
            });

            await message.reply(createChoicePayload(
                userId,
                `「${characterName}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                `どのキャラクターの別名「${alias}」を削除しますか？` +
                '番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterAliasRemoveSelections
            ));
            return;
        }

        await message.reply(
            await executeCharacterAliasRemove(matches[0], alias)
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクターの別名削除に失敗しました……。');
    }

    return;
}

// キャラクターそのものを削除
// 別名削除・元ネタ削除の判定に吸われないよう、別名を含まない場合のみ判定する
// 名前の中の「削除」等で誤反応しないよう、
// 「削除」「消して」「別名」は「」の外側だけで判定する
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    (commandTextWithoutQuotedNames.includes('削除') ||
        commandTextWithoutQuotedNames.includes('消して')) &&
    !commandTextWithoutQuotedNames.includes('別名')
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '削除するキャラクター名を「」で囲んで教えてくださいね。\n' +
                '例：「しの、キャラクター『○○』を削除して」'
            );
            return;
        }

        const characterName = nameMatch[1].trim();

        const matches = await findCharacters(characterName);

        if (matches.length === 0) {
            await message.reply(
                `「${characterName}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}\n` +
                    `   別名：${(character.aliases || []).join('、') || 'なし'}`
                );
            }

            characterDeleteSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name,
                    aliases: character.aliases || []
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${characterName}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                'どのキャラクターを削除しますか？' +
                '番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterDeleteSelections
            ));
            return;
        }

        await message.reply(
            await requestCharacterDeleteConfirmation(
                userId,
                matches[0]
            )
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクターの削除に失敗しました……。');
    }

    return;
}

// キャラクターを登録
if (
    commandText.includes('キャラクター') &&
    (
        commandText.includes('登録して') ||
        commandText.includes('追加して')
    )
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '登録するキャラクター名を「」で囲んで教えてくださいね。'
            );
            return;
        }

        const name = nameMatch[1].trim();

        if (!name || name.length > 100) {
            await message.reply(
                'キャラクター名は1文字以上、100文字以内でお願いしますね。'
            );
            return;
        }

        characterRegistrations.set(userId, {
            name: name
        });

        await message.reply(
            `「${name}」ですね。\n\n` +
            'このキャラクターの元ネタを教えてください。\n' +
            '登録済みの元ネタ名を送ってくださいね。'
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクター登録の開始に失敗しました……。');
    }

    return;
}

// 元ネタを登録
// 別名追加（「元ネタ『○○』に別名『△△』を追加して」）を
// 登録と誤判定しないよう、「別名」を含む場合は扱わない
if (
    commandText.includes('元ネタ') &&
    !commandText.includes('別名') &&
    (
        commandText.includes('登録して') ||
        commandText.includes('登録して！') ||
        commandText.includes('追加して')
    )
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '登録する元ネタ名を「」で囲んで教えてください。'
            );
            return;
        }

        const name = nameMatch[1].trim();

        const result = await createRelatedWork(name);

        if (!result.created) {
            const candidates = result.matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `「${name}」と一致する元ネタが既に登録されています。\n\n` +
                `${candidates}\n\n` +
                '別名として登録するか、新しい元ネタとして登録するか確認してください。'
            );
            return;
        }

        await message.reply(
            `元ネタを登録しました。\n\n` +
            `📚 名前：${result.relatedWork.name}\n` +
            `🆔 ID：${result.relatedWork.id}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの登録に失敗しました。');
    }

    return;
}

// 元ネタに別名を追加
if (
    commandText.includes('別名') &&
    (
        commandText.includes('追加して') ||
        commandText.includes('登録して')
    )
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '元ネタ名と追加する別名を、それぞれ「」で囲んで教えてください。'
            );
            return;
        }

        const relatedWorkName = nameMatches[0][1].trim();
        const alias = nameMatches[1][1].trim();

        const matches = await findRelatedWorks(relatedWorkName);

        if (matches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];

        const result = await addRelatedWorkAlias(
            target.id,
            alias
        );

        if (!result.added) {
            const candidates = result.matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `「${alias}」は既に登録済みの名前と一致しています。\n\n${candidates}`
            );
            return;
        }

        await message.reply(
            `別名を追加しました。\n\n` +
            `📚 元ネタ：${target.name}\n` +
            `🔖 追加した別名：${alias}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('別名の追加に失敗しました。');
    }

    return;
}

// キャラクターの名前を変更
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    ((commandText.includes('名前') &&
        (commandText.includes('変更') ||
            commandText.includes('変えて'))) ||
        commandText.includes('改名'))
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '変更前と変更後のキャラクター名を、それぞれ「」で囲んで教えてくださいね。\n' +
                '例：「しの、キャラクター『○○』の名前を『△△』に変更して」'
            );
            return;
        }

        const oldName = nameMatches[0][1].trim();
        const newName = nameMatches[1][1].trim();

        const matches = await findCharacters(oldName);

        if (matches.length === 0) {
            await message.reply(
                `「${oldName}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}`
                );
            }

            characterRenameSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name
                })),
                newName: newName
            });

            await message.reply(createChoicePayload(
                userId,
                `「${oldName}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                `どのキャラクターの名前を「${newName}」に変更しますか？` +
                '番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterRenameSelections
            ));
            return;
        }

        await message.reply(
            await executeCharacterRename(matches[0], newName)
        );

    } catch (error) {
        console.error(error);
        await message.reply('キャラクターの名前変更に失敗しました……。');
    }

    return;
}

// キャラクターの詳細を表示
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    commandText.includes('詳細')
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '詳細を確認したいキャラクター名を「」で囲んで教えてくださいね。'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findCharacters(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}`
                );
            }

            characterDetailSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${name}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                'どのキャラクターか、番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterDetailSelections
            ));
            return;
        }

        const details = await getCharacterDetails(matches[0].id);

        await message.reply(
            formatCharacterDetailMessage(details)
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            'キャラクターの詳細取得に失敗しました……。'
        );
    }

    return;
}


// キャラクターを検索
if (
    (commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
    (commandText.includes('検索') ||
        commandText.includes('探して') ||
        commandText.includes('探す'))
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '検索したいキャラクター名を「」で囲んで教えてくださいね。'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findCharacters(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        const displayList = [];

        for (const [index, character] of matches.entries()) {
            const works = await getRelatedWorksByCharacter(
                character.id
            );

            const aliases = character.aliases?.length
                ? character.aliases.join('、')
                : 'なし';

            displayList.push(
                `${index + 1}. **${character.name}**\n` +
                `   別名：${aliases}\n` +
                `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}`
            );
        }

        await message.reply(
            `🔎 **「${name}」のキャラクター検索結果**\n\n` +
            `${displayList.join('\n\n')}\n\n` +
            `見つかったキャラクター：${matches.length}件\n` +
            '詳しく知りたい場合は「キャラクター『名前』の詳細を見せて」と聞いてくださいね。'
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            'キャラクターの検索に失敗しました……。'
        );
    }

    return;
}


// キャラクターに関連する作品一覧を表示
if (
    ((commandText.includes('キャラクター') ||
        commandText.includes('キャラ')) &&
        (commandText.includes('関連作品') ||
            commandText.includes('登場する作品') ||
            commandText.includes('出てくる作品') ||
            commandText.includes('作品一覧'))) ||
    commandText.includes('登場する作品') ||
    commandText.includes('出てくる作品')
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '関連作品を確認したいキャラクター名を「」で囲んで教えてくださいね。'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findCharacters(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」というキャラクターは見つかりませんでした……。\n` +
                '名前や別名を確認してみてくださいね。'
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = [];

            for (const [index, character] of matches.entries()) {
                const works = await getRelatedWorksByCharacter(
                    character.id
                );

                candidates.push(
                    `${index + 1}. **${character.name}**\n` +
                    `   元ネタ：${works.map(work => work.name).join('、') || '未設定'}`
                );
            }

            characterArtworkSelections.set(userId, {
                candidates: matches.map(character => ({
                    id: character.id,
                    name: character.name
                }))
            });

            await message.reply(createChoicePayload(
                userId,
                `「${name}」という名前のキャラクターが複数見つかりました。\n\n` +
                `${candidates.join('\n\n')}\n\n` +
                'どのキャラクターか、番号で選んでくださいね。\n' +
                '（やめる場合は「キャンセル」と送ってください）',
                candidateChoices(candidateLabels(candidates)),
                characterArtworkSelections
            ));
            return;
        }

        const artworks = await getArtworksByCharacter(matches[0].id);

        await message.reply(
            formatCharacterArtworksMessage(matches[0], artworks)
        );

    } catch (error) {
        console.error(error);
        await message.reply(
            '関連作品一覧の取得に失敗しました……。'
        );
    }

    return;
}

// 元ネタの詳細を表示
if (
    commandText.includes('詳細') &&
    commandText.match(/[「『“"].+?[」』”"]/)
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '詳細を確認したい元ネタ名を「」で囲んで教えてください。'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findRelatedWorks(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];
        const usage = await checkRelatedWorkUsage(target.id);

        const aliases = target.aliases?.length
            ? target.aliases.join('、')
            : 'なし';

        await message.reply(
            `📚 **元ネタの詳細**\n\n` +
            `**正式名称：** ${target.name}\n` +
            `**別名：** ${aliases}\n` +
            `**関連作品数：** ${usage.count}件\n` +
            `**登録ID：** ${target.id}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの詳細取得に失敗しました。');
    }

    return;
}

// 元ネタの正式名称を変更
if (
    commandText.includes('名前変更') &&
    commandText.includes('元ネタ')
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '変更前と変更後の元ネタ名を、それぞれ「」で囲んで教えてください。'
            );
            return;
        }

        const oldName = nameMatches[0][1].trim();
        const newName = nameMatches[1][1].trim();

        const matches = await findRelatedWorks(oldName);

        if (matches.length === 0) {
            await message.reply(
                `「${oldName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];

        const result = await renameRelatedWork(
            target.id,
            newName
        );

        if (!result.renamed) {
            if (result.unchanged) {
                await message.reply(
                    '指定された名前は、現在の正式名称と同じです。'
                );
                return;
            }

            const candidates = result.matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `「${newName}」は既に別の元ネタで使用されています。\n\n${candidates}`
            );
            return;
        }

        await message.reply(
            `元ネタの正式名称を変更しました。\n\n` +
            `変更前：${target.name}\n` +
            `変更後：${result.relatedWork.name}\n` +
            `登録ID：${result.relatedWork.id}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの名前変更に失敗しました。');
    }

    return;
}

// 元ネタの別名を削除
if (
    commandText.includes('別名') &&
    (
        commandText.includes('削除して') ||
        commandText.includes('消して')
    )
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '元ネタ名と削除する別名を、それぞれ「」で囲んで教えてください。'
            );
            return;
        }

        const relatedWorkName = nameMatches[0][1].trim();
        const alias = nameMatches[1][1].trim();

        const matches = await findRelatedWorks(relatedWorkName);

        if (matches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];

        const result = await removeRelatedWorkAlias(
            target.id,
            alias
        );

        if (!result.removed) {
            await message.reply(
                `「${alias}」という別名は「${target.name}」に登録されていません。`
            );
            return;
        }

        await message.reply(
            `別名を削除しました。\n\n` +
            `📚 元ネタ：${target.name}\n` +
            `🔖 削除した別名：${result.removedAlias}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('別名の削除に失敗しました。');
    }

    return;
}

// 元ネタそのものを削除
if (
    commandText.includes('元ネタ') &&
    (
        commandText.includes('削除して') ||
        commandText.includes('消して')
    ) &&
    !commandText.includes('別名')
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '削除する元ネタ名を「」で囲んで教えてください。'
            );
            return;
        }

        const name = nameMatch[1].trim();
        const matches = await findRelatedWorks(name);

        if (matches.length === 0) {
            await message.reply(
                `「${name}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];

        const result = await deleteRelatedWork(target.id);

        if (!result.deleted) {
            await message.reply(
                `「${target.name}」は作品に関連付けられているため削除できません。\n\n` +
                `関連作品数：${result.count}件\n` +
                '先に作品との関連付けを解除してください。'
            );
            return;
        }

        await message.reply(
            `元ネタを削除しました。\n\n` +
            `📚 削除した名前：${result.relatedWork.name}\n` +
            `🆔 登録ID：${result.relatedWork.id}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの削除に失敗しました。');
    }

    return;
}

// 作品に元ネタを関連付ける
if (
    commandText.includes('関連付け') &&
    commandText.includes('元ネタ') &&
    !commandText.includes('解除して') &&
    !commandText.includes('外して')
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '作品のタイトルと元ネタ名を、それぞれ「」で囲んで教えてください。'
            );
            return;
        }

        const artworkName = nameMatches[0][1].trim();
        const relatedWorkName = nameMatches[1][1].trim();

        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        const artworkMatches = artworks.filter(
            item => item.title.toLowerCase() === artworkName.toLowerCase()
        );

        if (artworkMatches.length === 0) {
            await message.reply(
                `「${artworkName}」という作品は見つかりませんでした。`
            );
            return;
        }

        if (artworkMatches.length > 1) {
            await message.reply(
                `「${artworkName}」という名前の作品が複数あります。作品を特定してください。`
            );
            return;
        }

        const relatedWorkMatches = await findRelatedWorks(relatedWorkName);

        if (relatedWorkMatches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (relatedWorkMatches.length > 1) {
            const candidates = relatedWorkMatches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const result = await addRelatedWorkToArtwork(
            artworkMatches[0].id,
            relatedWorkMatches[0].id
        );

        if (!result.added) {
            await message.reply(
                `「${artworkName}」には、既に「${relatedWorkMatches[0].name}」が関連付けられています。`
            );
            return;
        }

        await message.reply(
            `元ネタを関連付けました。\n\n` +
            `🎨 作品：${result.artwork.title}\n` +
            `📚 元ネタ：${result.relatedWork.name}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの関連付けに失敗しました。');
    }

    return;
}

// 作品と元ネタの関連付けを解除
if (
    commandText.includes('関連付け') &&
    (
        commandText.includes('解除して') ||
        commandText.includes('外して')
    ) &&
    commandText.includes('元ネタ')
) {
    try {
        const nameMatches = [
            ...commandText.matchAll(/[「『“"](.+?)[」』”"]/g)
        ];

        if (nameMatches.length < 2) {
            await message.reply(
                '作品のタイトルと元ネタ名を、それぞれ「」で囲んで教えてください。'
            );
            return;
        }

        const artworkName = nameMatches[0][1].trim();
        const relatedWorkName = nameMatches[1][1].trim();

        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        const artworkMatches = artworks.filter(
            item => item.title.toLowerCase() === artworkName.toLowerCase()
        );

        if (artworkMatches.length === 0) {
            await message.reply(
                `「${artworkName}」という作品は見つかりませんでした。`
            );
            return;
        }

        if (artworkMatches.length > 1) {
            await message.reply(
                `「${artworkName}」という名前の作品が複数あります。作品を特定してください。`
            );
            return;
        }

        const relatedWorkMatches = await findRelatedWorks(relatedWorkName);

        if (relatedWorkMatches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (relatedWorkMatches.length > 1) {
            const candidates = relatedWorkMatches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const result = await removeRelatedWorkFromArtwork(
            artworkMatches[0].id,
            relatedWorkMatches[0].id
        );

        if (!result.removed) {
            await message.reply(
                `「${artworkName}」には「${relatedWorkMatches[0].name}」が関連付けられていません。`
            );
            return;
        }

        await message.reply(
            `元ネタとの関連付けを解除しました。\n\n` +
            `🎨 作品：${result.artwork.title}\n` +
            `📚 元ネタ：${result.relatedWork.name}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('元ネタの関連付け解除に失敗しました。');
    }

    return;
}

// 元ネタごとの関連作品一覧を表示
if (
    commandText.includes('関連作品一覧') ||
    commandText.includes('関連作品を見せて')
) {
    try {
        const nameMatch = commandText.match(
            /[「『“"](.+?)[」』”"]/
        );

        if (!nameMatch) {
            await message.reply(
                '関連作品を確認したい元ネタ名を「」で囲んで教えてください。'
            );
            return;
        }

        const relatedWorkName = nameMatch[1].trim();
        const matches = await findRelatedWorks(relatedWorkName);

        if (matches.length === 0) {
            await message.reply(
                `「${relatedWorkName}」という元ネタは見つかりませんでした。`
            );
            return;
        }

        if (matches.length > 1) {
            const candidates = matches
                .map(work => `・${work.name}`)
                .join('\n');

            await message.reply(
                `複数の候補が見つかりました。\n\n${candidates}\n\n対象を確認してください。`
            );
            return;
        }

        const target = matches[0];

        const artworks = await getArtworksByRelatedWork(target.id);

        if (artworks.length === 0) {
            await message.reply(
                `「${target.name}」に関連付けられた作品はまだありません。`
            );
            return;
        }

        const artworkList = artworks
            .map((artwork, index) =>
                `${index + 1}. **${artwork.title}**\n` +
                `   作者：${artwork.author || '不明'}`
            )
            .join('\n\n');

        await message.reply(
            `📚 **${target.name} の関連作品一覧**\n\n` +
            `登録作品数：${artworks.length}件\n\n` +
            artworkList
        );

    } catch (error) {
        console.error(error);
        await message.reply('関連作品一覧の取得に失敗しました。');
    }

    return;
}


// バックアップを今すぐ作る
if (
    /(?:^|[、,。\s])バックアップ(?:を)?(?:して|作って|作成して|取って)?[!！?？。．.\s]*$/
        .test(commandTextWithoutQuotedNames.trim())
) {
    try {
        const made = await backupAllDataFiles();
        await message.reply(
            'バックアップを作成しました。\n\n' +
            `対象ファイル：${made.length}件\n` +
            '保存場所は data/backups フォルダです。\n' +
            '各ファイルとも最新10世代まで残りますよ。'
        );
    } catch (error) {
        console.error(error);
        await message.reply(
            'ごめんなさい、バックアップに失敗しました……。' +
            'ターミナルのエラーを確認してくださいね。');
    }
    return;
}

// アーカイブ概要を表示
if (
    isListRequest(
        commandTextWithoutQuotedNames,
        'アーカイブ情報|アーカイブの状況|全体の状況|アーカイブ'
    ) &&
    /アーカイブ|全体の状況/.test(commandTextWithoutQuotedNames)
) {
    try {
        // 作品データを読み込む
        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        // コメントデータを読み込む
        let comments = [];

        try {
            const commentData = await readJsonText(COMMENTS_FILE);
            comments = JSON.parse(commentData);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
        }

        // 作者数を集計
        const authors = new Set(
            artworks
                .map(artwork => artwork.author)
                .filter(author => author)
        );

        // 登録者数を集計
        const registrants = new Set(
            artworks
                .map(artwork => artwork.registeredById)
                .filter(id => id)
        );

        await message.reply(
            `📚 **ART MEMORY アーカイブ情報**\n\n` +
            `🖼️ 総作品数：${artworks.length}作品\n` +
            `🎨 登録作者数：${authors.size}名\n` +
            `👤 登録者数：${registrants.size}名\n` +
            `💬 コメント総数：${comments.length}件`
        );

    } catch (error) {
        console.error(error);
        await message.reply('アーカイブ情報の読み込みに失敗しました。');
    }

    return;
}


    // 作者一覧を表示
if (
    isListRequest(
        commandTextWithoutQuotedNames,
        '登録作者一覧|作者一覧|作者の一覧|作者リスト'
    )
) {
    try {
        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        if (artworks.length === 0) {
            await message.reply('まだ作品が登録されていません。');
            return;
        }

        // 作者ごとに作品数を集計
        const authorCounts = new Map();

        for (const artwork of artworks) {
            const author = artwork.author || '作者不明';

            authorCounts.set(
                author,
                (authorCounts.get(author) || 0) + 1
            );
        }

        // 作者一覧を作成
        const display = [...authorCounts.entries()]
            .map(([author, count], index) => {
                return `**${index + 1}. ${author}**\n登録作品：${count}作品`;
            })
            .join('\n\n');

        await message.reply({
            content:
                `🎨 **登録作者一覧**\n\n` +
                `${display}\n\n` +
                `全${authorCounts.size}名`,
            allowedMentions: { parse: [] }
        });

    } catch (error) {
        console.error(error);
        await message.reply('作者一覧の読み込みに失敗しました。');
    }

    return;
}

    // 作品一覧を表示
    if (
    isListRequest(
        commandTextWithoutQuotedNames,
        '登録作品一覧|作品一覧|作品の一覧|作品リスト|登録した作品'
    )
) {
        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            if (artworks.length === 0) {
                await message.reply('まだ作品が登録されていません。');
                return;
            }

            const display = artworks.slice(0, 10).map((artwork, index) => {
            const author = artwork.author || '作者不明';
            const registeredBy = artwork.registeredBy || '登録者不明';

            return (
                `**${index + 1}. ${artwork.title}**\n` +
                `作者：${author}\n` +
                `登録者：${registeredBy}`
            );
        }).join('\n\n');

            const listSelectRow = artworkListSelectRow(artworks);

            await message.reply({
                content:
                    `📚 **登録作品一覧**\n\n${display}\n\n` +
                    `全${artworks.length}作品\n\n` +
                    '下のプルダウンから作品を選ぶと、' +
                    '詳細を表示しますよ。' +
                    (artworks.length > 25
                        ? '\n※プルダウンには先頭25作品まで' +
                          '表示しています。'
                        : ''),
                components: listSelectRow ? [listSelectRow] : [],
                allowedMentions: { parse: [] }
            });

        } catch (error) {
            console.error(error);
            await message.reply('作品一覧の読み込みに失敗しました。');
        }

        return;
    }


// ランダムに作品を表示（操作ボタン付き）
if (
    /(?:ランダム|適当)(?:に|で|な)?\s*(?:作品|絵|イラスト)?\s*(?:を)?\s*(?:表示して|見せて|出して|選んで|表示|見たい)?[!！?？。．.\s]*$/
        .test(commandTextWithoutQuotedNames.trim()) &&
    /ランダム|適当/.test(commandTextWithoutQuotedNames)
) {
    try {
        const payload = await buildRandomArtworkPayload(userId);

        if (!payload) {
            await message.reply('まだ作品が登録されていません。');
            return;
        }

        await message.reply(payload);

    } catch (error) {
        console.error(error);
        await message.reply('作品の読み込みに失敗しました。');
    }

    return;
}


    // 会話文から作者名を取り出す
    const authorMatch = commandText.match(
        /(.+?)(?:さん|くん|ちゃん)?(?:が作った|の)(?:作品|絵|イラスト)/
    );


    // 作者別に作品を検索
    
if (
    authorMatch &&
    !/^\d+\s*番/.test(commandText) &&
    !/詳細|詳しく|説明|紹介文|タイトル|名前/.test(commandText) &&
    /見せて|探して|ある|教えて|どれ|検索|見たい/.test(commandText)
)
 {
        try {
            // コマンドの後ろから検索ワードを取得
            const keyword = authorMatch[1].trim();

            if (!keyword) {
                await message.reply('検索したい作者名を入力してください。\n例：!search 島野');
                return;
            }

            // 保存データを読み込む
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            // 作者名で検索（部分一致・大文字小文字を区別しない）
            const results = artworks.filter(artwork =>
                artwork.author.toLowerCase().includes(keyword.toLowerCase())
            );

            if (results.length === 0) {
                await message.reply(`「${keyword}」の作品は見つかりませんでした。`);
                return;
            }

            // 検索結果を表示
            const display = results.slice(0, 10).map((artwork, index) => {
                return `**${index + 1}. ${artwork.title}**\n作者：${artwork.author}`;
            }).join('\n\n');

            await message.reply(
                `🔎 **「${keyword}」の検索結果**\n\n` +
                `${display}\n\n` +
                `全${results.length}作品`
            );

        } catch (error) {
            console.error(error);
            await message.reply('作品の検索に失敗しました。');
        }

        return;
    }


    // 作者変更の命令
    
    // 作者変更の命令
    if (
        commandText.includes('作者を変更') ||
        commandText.includes('作者を変えて') ||
        /作者を.+に(?:変更|変えて|して)/.test(commandText)
    ) {
        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            // 志乃への呼びかけや記号を取り除く
            const cleanedText = commandText
                .replace(/[「」『』]/g, '')
                .trim();

            // 作品のタイトルと新しい作者名を同時に取得
            const directMatch = cleanedText.match(
                /^(.+?)の作者を(.+?)(?:に)?(?:変更して|変更|変えて|にして)(?:ください)?[！!。]*$/
            );

            let keyword;
            let newAuthor;

            if (directMatch) {
                keyword = directMatch[1].trim();
                newAuthor = directMatch[2].trim();
            } else {
                // 従来どおり作品のタイトルだけを取得
                keyword = extractArtworkKeyword(commandText) ||
                    cleanedText
                        .replace(/の作者を(?:変更|変えて).*/g, '')
                        .replace(/作者を(?:変更|変えて).*/g, '')
                        .trim();
            }

            const results = artworks.filter(item =>
                item.title.toLowerCase().includes(keyword.toLowerCase())
            );

            if (results.length === 0) {
                await message.reply(
                    `「${keyword}」という作品は見つかりませんでした……。`
                );
                return;
            }

            if (results.length > 1) {
                await message.reply(
                    '候補が複数あります。もう少し作品のタイトルを詳しく教えてくださいね。'
                );
                return;
            }

            const artwork = results[0];

            // 新しい作者名まで指定されている場合
            if (newAuthor) {

                if (newAuthor.length > 100) {
                    await message.reply('作者名は100文字以内でお願いします。');
                    return;
                }

                const oldAuthor = artwork.author;
                artwork.author = newAuthor;

                await saveJsonFile(DATA_FILE, artworks);

                await message.reply(
                    `作者を変更しました。\n\n` +
                    `作品：${artwork.title}\n` +
                    `変更前：${oldAuthor}\n` +
                    `変更後：${newAuthor}`
                );

                console.log(
                    `作者を変更しました：${artwork.title} / ${oldAuthor} → ${newAuthor}`
                );

            } else {
                // 新しい作者名がない場合は従来の入力待ち
                authorEdits.set(userId, {
                    artworkId: artwork.id
                });

                await message.reply(
                    `「${artwork.title}」の作者を変更するのですね。新しい作者名を教えてください。`
                );
            }

        } catch (error) {
            console.error(error);
            await message.reply('作品情報の読み込み・変更に失敗しました……。');
        }

        return;
    }



// 作品のタイトルの変更

    if (
        commandText.includes('タイトルを変更') ||
        commandText.includes('タイトルを変えて') ||
        commandText.includes('名前を変更') ||
        commandText.includes('名前を変えて')
    ) {
        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            const keyword = extractArtworkKeyword(commandText) ||
                commandText
                    .replace(/の(?:タイトル|名前)を(?:変更|変えて).*/g, '')
                    .replace(/(?:タイトル|名前)を(?:変更|変えて).*/g, '')
                    .replace(/しの|シノ|志乃|琴真\s*志乃/g, '')
                    .replace(/[、,\s　！!。]/g, '')
                    .trim();

            const results = artworks.filter(item =>
                item.title.toLowerCase().includes(keyword.toLowerCase())
            );

            if (results.length === 0) {
                await message.reply(`「${keyword}」という作品は見つかりませんでした……。`);
                return;
            }

            if (results.length > 1) {
                await message.reply('候補が複数あります。もう少し作品のタイトルを詳しく教えてくださいね。');
                return;
            }

            titleEdits.set(userId, {
                artworkId: results[0].id
            });

            await message.reply(
                `「${results[0].title}」を変更するのですね。新しいタイトルを教えてください。`
            );

        } catch (error) {
            console.error(error);
            await message.reply('作品情報の読み込みに失敗しました……。');
        }

        return;
    }



// 作品紹介文の追加・変更
if (
    commandText.includes('説明を追加') ||
    commandText.includes('紹介文を追加') ||
    commandText.includes('説明を変更') ||
    commandText.includes('紹介文を変更')
) {
    try {
        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        // 対象の作品のタイトルを取り出す
        
        const keyword = extractArtworkKeyword(commandText) ||
            commandText
                .replace(/(?:に|の)?(?:説明|紹介文)を(?:追加|変更)(?:してほしい|して|してね|してください)?/g, '')
                .replace(/しの|シノ|志乃|琴真\s*志乃/g, '')
                .replace(/[、,\s　！!。]/g, '')
                .trim();

        console.log('説明文編集で受け取った命令:', commandText);
        console.log('作品検索に使うキーワード:', keyword);


        if (!keyword) {
            await message.reply('どの作品に紹介文を追加しますか？作品のタイトルを教えてくださいね。');
            return;
        }

        const results = artworks.filter(item =>
            item.title.toLowerCase().includes(keyword.toLowerCase())
        );

        if (results.length === 0) {
            await message.reply(`「${keyword}」という作品は見つかりませんでした……。`);
            return;
        }

        if (results.length > 1) {
            await message.reply('候補が複数あります。もう少し作品のタイトルを詳しく教えてくださいね。');
            return;
        }

        descriptionEdits.set(userId, {
            artworkId: results[0].id
        });

        await message.reply(
            `「${results[0].title}」に紹介文を追加するのですね。どんな内容にしましょうか？`
        );

    } catch (error) {
        console.error(error);
        await message.reply('作品情報の読み込みに失敗しました……。');
    }

    return;
}



    // 作品の詳細を表示
    

if (
    !commandTextWithoutQuotedNames.includes('一覧') &&
    (commandText.includes('詳細') ||
    commandText.includes('詳しく') ||
    commandText.includes('見せて') ||
    commandText.includes('見たい') ||
    commandText.includes('教えて'))
) {
    try {
        // 保存データを読み込む
        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        // 番号指定があるか確認
        const numberMatch = commandText.match(
            /(\d+)\s*番(?:目)?(?:の作品)?|作品番号\s*(\d+)/
        );

        let artwork;

        if (numberMatch) {
            const number = Number(numberMatch[1] || numberMatch[2]);
            artwork = artworks[number - 1];

            if (!artwork) {
                await message.reply('その番号の作品は見つかりませんでした……。');
                return;
            }

        } else {
            // 作品のタイトルから検索する
            
const keyword = extractArtworkKeyword(commandText) ||
    commandText
        .replace(/作品の詳細|作品詳細|作品について/g, '')
        .replace(/の詳細を|の詳細|について/g, '')
        .replace(/詳しく|詳細|見せて|見たい|教えて/g, '')
        .replace(/を|ください|お願い|！|!|。|〜/g, '')
        .trim();


            if (!keyword) {
                await message.reply('どの作品をご覧になりますか？作品のタイトルを教えてくださいね。');
                return;
            }

            const results = artworks.filter(item =>
                item.title.toLowerCase().includes(keyword.toLowerCase())
            );

            if (results.length === 0) {
                await message.reply(`「${keyword}」に該当する作品は見つかりませんでした……。`);
                return;
            }

            if (results.length > 1) {
                const display = results.map((item, index) => {
                    return `**${index + 1}. ${item.title}**（作者：${item.author}）`;
                }).join('\n');

                const candidateSelectRow =
                    artworkListSelectRow(
                        results,
                        '候補から作品を選んでください'
                    );

                await message.reply({
                    content:
                        `いくつか候補が見つかりました。\n\n${display}\n\n` +
                        '下のプルダウンから選ぶか、作品のタイトルを' +
                        'もう少し詳しく教えてくださいね。',
                    components: candidateSelectRow
                        ? [candidateSelectRow]
                        : [],
                    allowedMentions: { parse: [] }
                });
                return;
            }

            artwork = results[0];
        }

        // 作品詳細とコメントを画像付き・操作ボタン付きで表示
        await message.reply(
            await buildArtworkDetailPayload(
                artwork,
                artworks,
                userId
            )
        );

    } catch (error) {
        console.error(error);
        await message.reply('作品詳細の読み込みに失敗しました。');
    }

    return;
}




    // 志乃に呼びかけたのに、どの命令にも当てはまらなかった場合
    // 無反応にせず、メニューボタン付きで案内する。
    // 候補選択・確認・入力の待機中は、そちらの返信を優先して出さない。
    // ここに来るのは従来ルール（コマンド・隠し返答）をすべて
    // 通過した呼びかけだけなので、既存コマンドが常に優先される。
    if (shinoMatch && !hasPendingInteraction(userId)) {
        // 隠し返答（挨拶・お礼・日常の呼びかけ）
        const hiddenReply = findShinoHiddenReply(
            commandTextWithoutQuotedNames
        );

        if (hiddenReply) {
            await message.reply(hiddenReply);
            return;
        }

        // AI雑談（Gemini）。テキストだけを送り、画像付きの
        // メッセージでは使わない。キー未設定・無料枠切れ・
        // API停止時は null が返り、下の従来案内に戻る。
        // 操作らしい依頼（kind: 'operation'）は実行せず、
        // メニューボタン付きで案内する。
        if (!message.attachments.first()) {
            if (message.channel &&
                typeof message.channel.sendTyping === 'function') {
                await message.channel.sendTyping().catch(() => {});
            }

            const recentMessages =
                await fetchRecentContextMessages(message);
            const aiResult = await shinoAiChat(
                userId,
                calledCommand,
                { recentMessages: recentMessages }
            ).catch(() => null);

            if (aiResult && aiResult.kind === 'operation') {
                await message.reply(createMenuMessage(aiResult.reply));
                return;
            }

            if (aiResult &&
                (aiResult.kind === 'chat' ||
                    aiResult.kind === 'unsafe')) {
                await message.reply({
                    content: aiResult.reply,
                    allowedMentions: { parse: [] }
                });
                return;
            }
        }

        await message.reply(createMenuMessage(
            pickShinoLine(SHINO_NOT_UNDERSTOOD)
        ));
        return;
    }

    // 登録開始（従来の英語コマンドも残す）
    if (message.content === '!register') {
        const registration =
            startRegistration(userId, message.channel);

        if (message.attachments.first()) {
            await handleRegistrationImage(message, registration);
        } else {
            await message.reply(registrationImagePrompt(registration));
        }

        return;
    }

    // 登録キャンセル（登録途中でない場合も従来通り返信する）
    if (message.content === '!cancel') {
        cancelRegistration(userId);
        await message.reply('作品登録をキャンセルしました。');
        return;
    }

     if (message.content === '!favorite' || message.content.startsWith('!favorite ')) {
        try {
            const numberText = message.content.slice('!favorite'.length).trim();
            const number = Number(numberText);

            if (!numberText || !Number.isInteger(number) || number < 1) {
                await message.reply('作品番号を指定してください。\n例：!favorite 2');
                return;
            }

            // 作品データを読み込む
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            const artwork = artworks[number - 1];

            if (!artwork) {
                await message.reply('その番号の作品は見つかりませんでした。');
                return;
            }

            // お気に入りデータを読み込む
            let favorites = [];

            try {
                const favoriteData = await readJsonText(FAVORITES_FILE);
                favorites = JSON.parse(favoriteData);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }

            // すでに登録済みか確認
            const alreadyFavorite = favorites.some(item =>
                item.userId === userId && item.artworkId === artwork.id
            );

            if (alreadyFavorite) {
                await message.reply('この作品はすでにお気に入り登録されています。');
                return;
            }

            // お気に入りに追加
            favorites.push({
                userId: userId,
                artworkId: artwork.id
            });

            await saveJsonFile(FAVORITES_FILE, favorites);

            await message.reply(
                `⭐ **お気に入り登録しました。**\n\n` +
                `作品：${artwork.title}\n` +
                `作者：${artwork.author}`
            );

        } catch (error) {
            console.error(error);
            await message.reply('お気に入り登録に失敗しました。');
        }

        return;
    }


    // お気に入り一覧を表示
    if (message.content === '!favorites') {
        try {
            // お気に入りデータを読み込む
            let favorites = [];

            try {
                const favoriteData = await readJsonText(FAVORITES_FILE);
                favorites = JSON.parse(favoriteData);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }

            // 自分のお気に入りだけを取得
            const myFavorites = favorites.filter(item =>
                item.userId === userId
            );

            if (myFavorites.length === 0) {
                await message.reply('まだお気に入り登録した作品がありません。');
                return;
            }

            // 作品データを読み込む
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            // お気に入り作品を探す
            const favoriteArtworks = myFavorites
                .map(item => artworks.find(artwork =>
                    artwork.id === item.artworkId
                ))
                .filter(artwork => artwork);

            if (favoriteArtworks.length === 0) {
                await message.reply('お気に入り作品が見つかりませんでした。');
                return;
            }

            // 一覧を作成
            const display = favoriteArtworks.map((artwork, index) => {
                return `**${index + 1}. ${artwork.title}**\n作者：${artwork.author}`;
            }).join('\n\n');

            const favoriteSelectRow = artworkListSelectRow(
                favoriteArtworks,
                'お気に入り作品を選ぶと詳細を表示します'
            );

            await message.reply({
                content:
                    `⭐ **お気に入り作品一覧**\n\n` +
                    `${display}\n\n` +
                    `お気に入り合計：${favoriteArtworks.length}作品\n\n` +
                    '下のプルダウンから作品を選ぶと、' +
                    '詳細を表示しますよ。',
                components: favoriteSelectRow
                    ? [favoriteSelectRow]
                    : [],
                allowedMentions: { parse: [] }
            });

        } catch (error) {
            console.error(error);
            await message.reply('お気に入り一覧の読み込みに失敗しました。');
        }

        return;
    }


// お気に入り解除
if (message.content.startsWith('!unfavorite')) {
    try {
        const numberText = message.content.split(' ')[1];
        const number = Number(numberText);

        if (!number || !Number.isInteger(number)) {
            await message.reply(
                '作品番号を指定してください。\n例：!unfavorite 2'
            );
            return;
        }

        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);

        const artwork = artworks[number - 1];

        if (!artwork) {
            await message.reply('その番号の作品は見つかりませんでした。');
            return;
        }

        const favoriteData = await readJsonText(FAVORITES_FILE);
        let favorites = JSON.parse(favoriteData);

        const favoriteIndex = favorites.findIndex(item =>
            item.userId === userId &&
            item.artworkId === artwork.id
        );

        if (favoriteIndex === -1) {
            await message.reply('この作品はお気に入り登録されていません。');
            return;
        }

        favorites.splice(favoriteIndex, 1);

        await saveJsonFile(FAVORITES_FILE, favorites);

        await message.reply(
            `🗑️ **お気に入り解除完了**\n\n` +
            `**${artwork.title}**\n` +
            `作者：${artwork.author}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('お気に入り解除に失敗しました。');
    }

    return;
}

// コメント投稿
if (message.content.startsWith('!comment ')) {
    try {
        const parts = message.content.split(' ');
        const number = Number(parts[1]);
        const commentText = parts.slice(2).join(' ');

        if (!Number.isInteger(number) || number <= 0 || !commentText) {
            await message.reply(
                '作品番号とコメントを入力してください。\n例：!comment 2 この色使い好き！'
            );
            return;
        }

        const data = await readJsonText(DATA_FILE);
        const artworks = JSON.parse(data);
        const artwork = artworks[number - 1];

        if (!artwork) {
            await message.reply('その番号の作品は見つかりませんでした。');
            return;
        }

        const commentData = await readJsonText(COMMENTS_FILE);
        const comments = JSON.parse(commentData);

        comments.push({
            id: randomUUID(),
            artworkId: artwork.id,
            userId: userId,
            userName: message.member?.displayName || message.author.username,
            comment: commentText,
            createdAt: new Date().toISOString()
        });

        await saveJsonFile(COMMENTS_FILE, comments);

        await message.reply(
            `💬 **コメントを保存しました。**\n\n` +
            `作品：${artwork.title}\n` +
            `コメント：${commentText}`
        );

    } catch (error) {
        console.error(error);
        await message.reply('コメントの保存に失敗しました。');
    }

    return;
}


    // 作者変更待ちの場合
    const authorEdit = authorEdits.get(userId);

    if (authorEdit) {
        const newAuthor = message.content.trim();

        if (!newAuthor || newAuthor.length > 100) {
            await message.reply('作者名は1文字以上、100文字以内でお願いしますね。');
            return;
        }

        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            const artwork = artworks.find(
                item => item.id === authorEdit.artworkId
            );

            if (!artwork) {
                await message.reply('変更する作品が見つかりませんでした……。');
                authorEdits.delete(userId);
                return;
            }

            const oldAuthor = artwork.author;
            artwork.author = newAuthor;

            await saveJsonFile(DATA_FILE, artworks);

            authorEdits.delete(userId);

            await message.reply(
                `作品の作者を変更しました。\n\n` +
                `作品：${artwork.title}\n` +
                `変更前：${oldAuthor}\n` +
                `変更後：${newAuthor}`
            );

            console.log(
                `作者を変更しました：${artwork.title} / ${oldAuthor} → ${newAuthor}`
            );

        } catch (error) {
            console.error(error);
            await message.reply('作者の変更に失敗しました……。');
        }

        return;
    }


    // タイトル変更待ちの場合
    const titleEdit = titleEdits.get(userId);

    if (titleEdit) {
        const newTitle = message.content.trim();

        if (!newTitle || newTitle.length > 100) {
            await message.reply('タイトルは1文字以上、100文字以内でお願いしますね。');
            return;
        }

        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            const artwork = artworks.find(
                item => item.id === titleEdit.artworkId
            );

            if (!artwork) {
                await message.reply('変更する作品が見つかりませんでした……。');
                titleEdits.delete(userId);
                return;
            }

            const oldTitle = artwork.title;
            artwork.title = newTitle;

            await saveJsonFile(DATA_FILE, artworks);

            titleEdits.delete(userId);

            await message.reply(
                `作品のタイトルを変更しました。\n\n` +
                `変更前：${oldTitle}\n` +
                `変更後：${newTitle}`
            );

        } catch (error) {
            console.error(error);
            await message.reply('タイトルの変更に失敗しました……。');
        }

        return;
    }


    // 作品説明文の入力待ちの場合
    const descriptionEdit = descriptionEdits.get(userId);

    if (descriptionEdit) {
        const newDescription = message.content.trim();

        if (!newDescription || newDescription.length > 1000) {
            await message.reply('紹介文は1文字以上、1000文字以内でお願いしますね。');
            return;
        }

        try {
            const data = await readJsonText(DATA_FILE);
            const artworks = JSON.parse(data);

            const artwork = artworks.find(
                item => item.id === descriptionEdit.artworkId
            );

            if (!artwork) {
                await message.reply('対象の作品が見つかりませんでした……。');
                descriptionEdits.delete(userId);
                return;
            }

            artwork.description = newDescription;

            await saveJsonFile(DATA_FILE, artworks);

            descriptionEdits.delete(userId);

            await message.reply(
                `紹介文を追加しました。\n\n` +
                `**作品：** ${artwork.title}\n` +
                `**紹介文：** ${newDescription}`
            );

        } catch (error) {
            console.error(error);
            await message.reply('紹介文の保存に失敗しました……。');
        }

        return;
    }


    const registration = registrations.get(userId);

    if (!registration) return;

    // 画像を受け取る（確認画面で確定するまでは保存しない）
    if (registration.stage === 'image') {
        registration.channel = message.channel;
        await handleRegistrationImage(message, registration);
        return;
    }

    // ボタン・プルダウン・入力フォームで進める段階では、
    // チャットの文章では進まないことを案内する
    if (message.content.trim()) {
        await message.reply({
            content:
                '作品登録の途中ですよ。\n' +
                '上のボタンやプルダウンから選んでくださいね。' +
                'やめる場合は下のキャンセルボタンか、' +
                '「キャンセル」と送ってください。',
            components: [regCancelRow(registration)]
        });
    }

};

client.on('messageCreate', (message) => {
    enqueueOperation(async () => {
        try {
            await handleMessage(message);
        } catch (error) {
            console.error('メッセージ処理でエラーが発生しました:', error);
            if (error && error.rawError) {
                console.error(JSON.stringify(error.rawError, null, 2));
            }
            await message.reply(
                'ごめんなさい、うまく処理できませんでした……。' +
                'もう一度試してみてくださいね。'
            ).catch(() => {});
        }
    });
});

// 作品を保存する共通処理
const saveArtwork = async (registration, author, user) => {

    let artworks = [];

    try {
        const data = await readJsonText(DATA_FILE);
        artworks = JSON.parse(data);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    const artwork = {
        id: randomUUID(),
        title: registration.title,
        author: author,
        registeredBy: user.globalName || user.username,
        registeredById: user.id,
        createdAt: new Date().toISOString(),
        imageFile: registration.imageFile,
        // 登録フローで設定された分類（無い場合は空配列）
        relatedWorkIds: registration.relatedWorkIds || [],
        characterIds: registration.characterIds || [],
        tagIds: registration.tagIds || []
    };

    if (registration.description) {
        artwork.description = registration.description;
    }

    artworks.push(artwork);

    await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });

    await saveJsonFile(DATA_FILE, artworks);

    cancelRegistration(user.id);

    return {
        artwork: artwork,
        number: artworks.length
    };
};

// ===== 管理メニュー（直感的UI改善・第5段階） =====
// 「しの、メニュー」のタグ／キャラクター・元ネタから、
// 対象をプルダウンで選んで操作ボタンで管理できる入口。
// パネルは開いた本人にだけ見える形（ephemeral）で表示する。
// 名前変更・別名・削除・新規登録は、対応する言い方を送った場合と
// 同じ処理（handleMessage）を通すため、似た候補の確認・同名候補
// 選択・削除確認（第3段階のボタン化）がそのまま働く。
// 既存の言い方も従来通り使える。

const mgmtButton = (customId, label, style) =>
    new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(label)
        .setStyle(style || ButtonStyle.Secondary);

const mgmtSelectRow = (customId, placeholder, options) =>
    new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId(customId)
            .setPlaceholder(placeholder)
            .addOptions(options.slice(0, 25))
    );

// タグ管理パネル
const mgmtTagPanel = async () => {
    const tags = await getTagList();
    const artworks = await loadArtworks();
    const usage = (tagId) => artworks.filter(artwork =>
        (artwork.tagIds || []).includes(tagId)).length;

    const rows = [];

    if (tags.length > 0) {
        rows.push(mgmtSelectRow(
            'mgmt_select_tag',
            '管理するタグを選んでください',
            tags.map(tag => ({
                label: truncateOption(tag.name),
                description: `使用作品：${usage(tag.id)}件`,
                value: tag.id
            }))
        ));
    }

    rows.push(new ActionRowBuilder().addComponents(
        mgmtButton('mgmt_new_tag', '➕ 新しいタグを登録',
            ButtonStyle.Primary),
        mgmtButton('mgmt_cmd_taglist', '🏷️ タグ一覧'),
        mgmtButton('mgmt_cmd_taggroup', '🗂️ タグ別作品一覧')
    ));
    rows.push(...createMenuButtons());

    return {
        content:
            '🏷️ **タグ管理**\n\n' +
            (tags.length > 0
                ? 'プルダウンからタグを選ぶと、作品一覧・名前変更・' +
                  '削除のボタンが出ますよ。' +
                  (tags.length > 25
                      ? '\n※プルダウンには先頭25件まで表示しています。' +
                        'それ以外は言い方で操作できます。'
                      : '')
                : 'まだタグが登録されていません。\n' +
                  '「➕ 新しいタグを登録」からどうぞ。'),
        components: rows
    };
};

// キャラクター・元ネタ管理パネル
const mgmtCharacterPanel = async () => {
    const characters = await getCharacterList();
    const relatedWorks = await getRelatedWorkList();
    const relatedName = (id) => {
        const work = relatedWorks.find(item => item.id === id);
        return work ? work.name : '未設定';
    };

    const rows = [];

    if (characters.length > 0) {
        rows.push(mgmtSelectRow(
            'mgmt_select_char',
            '管理するキャラクターを選んでください',
            characters.map(character => ({
                label: truncateOption(character.name),
                description: truncateOption(
                    '元ネタ：' + ((character.relatedWorkIds || [])
                        .map(relatedName).join('、') || '未設定')
                ),
                value: character.id
            }))
        ));
    }

    if (relatedWorks.length > 0) {
        rows.push(mgmtSelectRow(
            'mgmt_select_rel',
            '管理する元ネタを選んでください',
            relatedWorks.map(work => ({
                label: truncateOption(work.name),
                description: truncateOption(
                    '別名：' + ((work.aliases || []).join('、') ||
                        'なし')
                ),
                value: work.id
            }))
        ));
    }

    rows.push(new ActionRowBuilder().addComponents(
        mgmtButton('mgmt_new_char', '➕ 新しいキャラクター',
            ButtonStyle.Primary),
        mgmtButton('mgmt_new_rel', '➕ 新しい元ネタ',
            ButtonStyle.Primary)
    ));
    rows.push(new ActionRowBuilder().addComponents(
        mgmtButton('mgmt_cmd_charlist', '👤 キャラクター一覧'),
        mgmtButton('mgmt_cmd_rellist', '📚 元ネタ一覧'),
        mgmtButton('mgmt_cmd_relchars', '🗂️ 元ネタ別キャラクター')
    ));
    rows.push(...createMenuButtons());

    const over = characters.length > 25 || relatedWorks.length > 25;

    return {
        content:
            '👤 **キャラクター・元ネタ管理**\n\n' +
            'プルダウンから対象を選ぶと、詳細・名前変更・別名・' +
            '削除などのボタンが出ますよ。' +
            (over
                ? '\n※プルダウンには先頭25件まで表示しています。' +
                  'それ以外は言い方で操作できます。'
                : ''),
        components: rows.slice(0, 5)
    };
};

// 対象別パネル（タグ）
const mgmtTagTargetPanel = async (tag) => {
    const artworks = await getArtworksByTagIds([tag.id]);

    return {
        content:
            `🏷️ **タグ「${tag.name}」**\n\n` +
            `使用作品：${artworks.length}件\n\n` +
            '下のボタンから操作できますよ。',
        components: [
            new ActionRowBuilder().addComponents(
                mgmtButton(`mgmt_tag_artworks_${tag.id}`,
                    '🎨 作品一覧', ButtonStyle.Primary),
                mgmtButton(`mgmt_tag_rename_${tag.id}`,
                    '✏️ 名前変更'),
                mgmtButton(`mgmt_tag_delete_${tag.id}`,
                    '🗑️ 削除', ButtonStyle.Danger)
            ),
            new ActionRowBuilder().addComponents(
                mgmtButton('mgmt_panel_tags', '⬅️ タグ管理へ戻る')
            )
        ]
    };
};

// 対象別パネル（キャラクター）
const mgmtCharacterTargetPanel = async (character) => {
    const relatedWorks =
        await getRelatedWorksByCharacter(character.id);

    return {
        content:
            `👤 **キャラクター「${character.name}」**\n\n` +
            `📚 元ネタ：${relatedWorks.map(w => w.name).join('、') || '未設定'}\n` +
            `🔖 別名：${(character.aliases || []).join('、') || 'なし'}\n\n` +
            '下のボタンから操作できますよ。',
        components: [
            new ActionRowBuilder().addComponents(
                mgmtButton(`mgmt_char_detail_${character.id}`,
                    '👤 詳細', ButtonStyle.Primary),
                mgmtButton(`mgmt_char_artworks_${character.id}`,
                    '🎨 関連作品'),
                mgmtButton(`mgmt_char_rename_${character.id}`,
                    '✏️ 名前変更')
            ),
            new ActionRowBuilder().addComponents(
                mgmtButton(`mgmt_char_aliasadd_${character.id}`,
                    '🔖 別名を追加'),
                mgmtButton(`mgmt_char_aliasremove_${character.id}`,
                    '🔖 別名を削除'),
                mgmtButton(`mgmt_char_delete_${character.id}`,
                    '🗑️ 削除', ButtonStyle.Danger)
            ),
            new ActionRowBuilder().addComponents(
                mgmtButton('mgmt_panel_chars',
                    '⬅️ キャラクター・元ネタ管理へ戻る')
            )
        ]
    };
};

// 対象別パネル（元ネタ）
const mgmtRelatedTargetPanel = async (work) => {
    const usage = await checkRelatedWorkUsage(work.id);
    const characters = await getCharactersByRelatedWork(work.id);

    return {
        content:
            `📚 **元ネタ「${work.name}」**\n\n` +
            `🔖 別名：${(work.aliases || []).join('、') || 'なし'}\n` +
            `👤 キャラクター：${characters.length}件\n` +
            `🎨 関連作品：${usage.count}件\n\n` +
            '下のボタンから操作できますよ。',
        components: [
            new ActionRowBuilder().addComponents(
                mgmtButton(`mgmt_rel_detail_${work.id}`,
                    '📚 詳細', ButtonStyle.Primary),
                mgmtButton(`mgmt_rel_chars_${work.id}`,
                    '👤 キャラクター一覧'),
                mgmtButton(`mgmt_rel_rename_${work.id}`,
                    '✏️ 名前変更')
            ),
            new ActionRowBuilder().addComponents(
                mgmtButton(`mgmt_rel_aliasadd_${work.id}`,
                    '🔖 別名を追加'),
                mgmtButton(`mgmt_rel_aliasremove_${work.id}`,
                    '🔖 別名を削除'),
                mgmtButton(`mgmt_rel_delete_${work.id}`,
                    '🗑️ 削除', ButtonStyle.Danger)
            ),
            new ActionRowBuilder().addComponents(
                mgmtButton('mgmt_panel_chars',
                    '⬅️ キャラクター・元ネタ管理へ戻る')
            )
        ]
    };
};

// 管理メニューの名前入力フォーム
const mgmtNameModal = (kind, targetId, title, label, value) =>
    new ModalBuilder()
        .setCustomId(`mgmt_modal_${kind}_${targetId || 'new'}`)
        .setTitle(title)
        .addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('name')
                .setLabel(label)
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(100)
                .setValue(value || '')
        ));

// 言い方を送った場合と同じ処理を通す（確認・候補選択ボタンも働く）
const runMgmtCommand = async (interaction, content) => {
    let responded = false;

    if (interaction.isModalSubmit &&
        interaction.isModalSubmit()) {
        await interaction.deferUpdate();
        responded = true;
    }

    const fakeMessage = {
        author: {
            id: interaction.user.id,
            bot: false,
            username: interaction.user.username,
            globalName: interaction.user.globalName
        },
        content: content,
        channel: interaction.channel,
        guild: interaction.guild,
        member: interaction.member,
        attachments: { first: () => null, size: 0 },
        reply: async (payload) => {
            const normalized = typeof payload === 'string'
                ? { content: payload, components: [] }
                : { ...payload, components: payload.components || [] };

            if (!responded) {
                responded = true;
                return interaction.update(normalized);
            }

            if (interaction.isModalSubmit &&
                interaction.isModalSubmit()) {
                return interaction.editReply(normalized);
            }

            return interaction.followUp({
                ...normalized,
                flags: MessageFlags.Ephemeral
            });
        }
    };

    await handleMessage(fakeMessage);

    if (!responded) {
        await interaction.update({
            content: '受け付けました。',
            components: []
        });
    }
};


// メニュー・登録フロー・作者選択のインタラクション処理
const handleInteraction = async (interaction) => {
    // 管理メニュー（直感的UI改善・第5段階）
    if (interaction.customId.startsWith('mgmt_')) {
        try {
            const customId = interaction.customId;

            // 名前入力フォームの送信
            if (interaction.isModalSubmit &&
                interaction.isModalSubmit()) {
                const parts = customId.split('_');
                const kind = parts[2];
                const targetId = parts.slice(3).join('_');
                const name = interaction.fields
                    .getTextInputValue('name').trim();

                if (!name) {
                    await interaction.reply({
                        content: '名前を入力してくださいね。',
                        flags: MessageFlags.Ephemeral
                    });
                    return;
                }

                const tag = targetId !== 'new'
                    ? await getTagById(targetId) : null;
                const character = targetId !== 'new'
                    ? await getCharacterById(targetId) : null;
                const work = targetId !== 'new'
                    ? await getRelatedWorkById(targetId) : null;

                const commands = {
                    newtag: `しの、タグ『${name}』を登録して`,
                    newchar:
                        `しの、キャラクター『${name}』を登録して`,
                    newrel: `しの、元ネタ『${name}』を登録して`,
                    tagrename: tag
                        ? `しの、タグ『${tag.name}』の名前を` +
                          `『${name}』に変更して` : null,
                    charrename: character
                        ? `しの、キャラクター『${character.name}』` +
                          `の名前を『${name}』に変更して` : null,
                    relrename: work
                        ? `しの、元ネタ『${work.name}』を` +
                          `『${name}』に名前変更して` : null,
                    charaliasadd: character
                        ? `しの、キャラクター『${character.name}』` +
                          `に別名『${name}』を追加して` : null,
                    charaliasremove: character
                        ? `しの、キャラクター『${character.name}』` +
                          `の別名『${name}』を削除して` : null,
                    relaliasadd: work
                        ? `しの、元ネタ『${work.name}』に別名` +
                          `『${name}』を追加して` : null,
                    relaliasremove: work
                        ? `しの、元ネタ『${work.name}』の別名` +
                          `『${name}』を削除して` : null
                };

                const command = commands[kind];

                if (!command) {
                    await interaction.reply({
                        content:
                            '対象が見つかりませんでした……。\n' +
                            '「しの、メニュー」からもう一度' +
                            '開いてくださいね。',
                        flags: MessageFlags.Ephemeral
                    });
                    return;
                }

                await runMgmtCommand(interaction, command);
                return;
            }

            // プルダウンで対象を選択
            if (interaction.isStringSelectMenu &&
                interaction.isStringSelectMenu()) {
                const selectedId = interaction.values[0];

                if (customId === 'mgmt_select_tag') {
                    const tag = await getTagById(selectedId);
                    await interaction.update(tag
                        ? await mgmtTagTargetPanel(tag)
                        : {
                            content: 'そのタグは見つかりませんでした……。',
                            components: []
                        });
                    return;
                }

                if (customId === 'mgmt_select_char') {
                    const character =
                        await getCharacterById(selectedId);
                    await interaction.update(character
                        ? await mgmtCharacterTargetPanel(character)
                        : {
                            content:
                                'そのキャラクターは見つかりませんでした……。',
                            components: []
                        });
                    return;
                }

                if (customId === 'mgmt_select_rel') {
                    const work =
                        await getRelatedWorkById(selectedId);
                    await interaction.update(work
                        ? await mgmtRelatedTargetPanel(work)
                        : {
                            content:
                                'その元ネタは見つかりませんでした……。',
                            components: []
                        });
                    return;
                }
            }

            if (!interaction.isButton || !interaction.isButton()) {
                return;
            }

            // パネルへ戻る
            if (customId === 'mgmt_panel_tags') {
                await interaction.update(await mgmtTagPanel());
                return;
            }

            if (customId === 'mgmt_panel_chars') {
                await interaction.update(
                    await mgmtCharacterPanel());
                return;
            }

            // 新規登録フォームを開く
            const newModals = {
                mgmt_new_tag: ['newtag', '新しいタグを登録',
                    'タグの名前'],
                mgmt_new_char: ['newchar',
                    '新しいキャラクターを登録',
                    'キャラクターの名前'],
                mgmt_new_rel: ['newrel', '新しい元ネタを登録',
                    '元ネタの名前']
            };

            if (newModals[customId]) {
                const [kind, title, label] = newModals[customId];
                await interaction.showModal(
                    mgmtNameModal(kind, 'new', title, label));
                return;
            }

            // 一覧系（言い方と同じ処理）
            const listCommands = {
                mgmt_cmd_taglist: 'しの、タグ一覧を見せて',
                mgmt_cmd_taggroup: 'しの、タグ別作品一覧を見せて',
                mgmt_cmd_charlist:
                    'しの、キャラクター一覧を見せて',
                mgmt_cmd_rellist: 'しの、元ネタ一覧を見せて',
                mgmt_cmd_relchars:
                    'しの、元ネタ別キャラクター一覧を見せて'
            };

            if (listCommands[customId]) {
                await runMgmtCommand(
                    interaction, listCommands[customId]);
                return;
            }

            // 対象別ボタン mgmt_<type>_<action>_<id>
            const match = customId.match(
                /^mgmt_(tag|char|rel)_([a-z]+)_(.+)$/);

            if (!match) return;

            const [, type, action, targetId] = match;

            if (type === 'tag') {
                const tag = await getTagById(targetId);

                if (!tag) {
                    await interaction.update({
                        content: 'そのタグは見つかりませんでした……。',
                        components: []
                    });
                    return;
                }

                if (action === 'artworks') {
                    const artworks =
                        await getArtworksByTagIds([tag.id]);
                    await interaction.update({
                        content: formatTagArtworksMessage(
                            [tag], artworks),
                        components: [new ActionRowBuilder()
                            .addComponents(mgmtButton(
                                'mgmt_panel_tags',
                                '⬅️ タグ管理へ戻る'))]
                    });
                    return;
                }

                if (action === 'rename') {
                    await interaction.showModal(mgmtNameModal(
                        'tagrename', tag.id,
                        'タグの名前変更', '新しい名前', tag.name));
                    return;
                }

                if (action === 'delete') {
                    await runMgmtCommand(interaction,
                        `しの、タグ『${tag.name}』を削除して`);
                    return;
                }
            }

            if (type === 'char') {
                const character =
                    await getCharacterById(targetId);

                if (!character) {
                    await interaction.update({
                        content:
                            'そのキャラクターは見つかりませんでした……。',
                        components: []
                    });
                    return;
                }

                if (action === 'detail') {
                    const details =
                        await getCharacterDetails(character.id);
                    await interaction.update({
                        content:
                            formatCharacterDetailMessage(details),
                        components: [new ActionRowBuilder()
                            .addComponents(mgmtButton(
                                'mgmt_panel_chars',
                                '⬅️ キャラクター・元ネタ管理へ戻る'))]
                    });
                    return;
                }

                if (action === 'artworks') {
                    const artworks =
                        await getArtworksByCharacter(character.id);
                    await interaction.update({
                        content: formatCharacterArtworksMessage(
                            character, artworks),
                        components: [new ActionRowBuilder()
                            .addComponents(mgmtButton(
                                'mgmt_panel_chars',
                                '⬅️ キャラクター・元ネタ管理へ戻る'))]
                    });
                    return;
                }

                const modals = {
                    rename: ['charrename', 'キャラクターの名前変更',
                        '新しい名前', character.name],
                    aliasadd: ['charaliasadd', '別名を追加',
                        '追加する別名', ''],
                    aliasremove: ['charaliasremove', '別名を削除',
                        '削除する別名', '']
                };

                if (modals[action]) {
                    const [kind, title, label, value] =
                        modals[action];
                    await interaction.showModal(mgmtNameModal(
                        kind, character.id, title, label, value));
                    return;
                }

                if (action === 'delete') {
                    await runMgmtCommand(interaction,
                        `しの、キャラクター『${character.name}』` +
                        'を削除して');
                    return;
                }
            }

            if (type === 'rel') {
                const work = await getRelatedWorkById(targetId);

                if (!work) {
                    await interaction.update({
                        content:
                            'その元ネタは見つかりませんでした……。',
                        components: []
                    });
                    return;
                }

                if (action === 'detail') {
                    const usage =
                        await checkRelatedWorkUsage(work.id);
                    await interaction.update({
                        content:
                            '📚 **元ネタの詳細**\n\n' +
                            `**正式名称：** ${work.name}\n` +
                            `**別名：** ${(work.aliases || []).join('、') || 'なし'}\n` +
                            `**関連作品数：** ${usage.count}件\n` +
                            `**登録ID：** ${work.id}`,
                        components: [new ActionRowBuilder()
                            .addComponents(mgmtButton(
                                'mgmt_panel_chars',
                                '⬅️ キャラクター・元ネタ管理へ戻る'))]
                    });
                    return;
                }

                if (action === 'chars') {
                    await runMgmtCommand(interaction,
                        `しの、『${work.name}』の` +
                        'キャラクター一覧を見せて');
                    return;
                }

                const modals = {
                    rename: ['relrename', '元ネタの名前変更',
                        '新しい名前', work.name],
                    aliasadd: ['relaliasadd', '別名を追加',
                        '追加する別名', ''],
                    aliasremove: ['relaliasremove', '別名を削除',
                        '削除する別名', '']
                };

                if (modals[action]) {
                    const [kind, title, label, value] =
                        modals[action];
                    await interaction.showModal(mgmtNameModal(
                        kind, work.id, title, label, value));
                    return;
                }

                if (action === 'delete') {
                    await runMgmtCommand(interaction,
                        `しの、元ネタ『${work.name}』を削除して`);
                    return;
                }
            }
        } catch (error) {
            console.error(
                '管理メニューの処理でエラーが発生しました:', error);
            try {
                const payload = {
                    content:
                        'ごめんなさい、処理に失敗しました……。\n' +
                        'もう一度試してくださいね。',
                    flags: MessageFlags.Ephemeral
                };
                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp(payload);
                } else {
                    await interaction.reply(payload);
                }
            } catch (replyError) {
                console.error(replyError);
            }
        }
        return;
    }


    // 候補選択・確認ボタン（直感的UI改善・第3段階）
    // 押せるのは依頼した本人のみ。対応する文字返信を送った場合と
    // 同じ処理（handleMessage）を通し、元のメッセージを更新して
    // ボタンを消すことで二重実行を防ぐ。
    if (
        interaction.isButton() &&
        interaction.customId.startsWith('choice_')
    ) {
        const [, token, indexText] =
            interaction.customId.split('_');
        const pending = pendingChoiceButtons.get(token);
        const answer = pending
            ? pending.answers[Number(indexText)]
            : undefined;

        const expired =
            !pending ||
            pending.expiresAt < Date.now() ||
            answer === undefined ||
            (pending.guardMap &&
                pending.guardMap.get(pending.userId) !==
                    pending.guardValue);

        if (expired || interaction.user.id !== pending.userId) {
            if (expired) pendingChoiceButtons.delete(token);
            try {
                await interaction.reply({
                    content: expired
                        ? 'この選択はすでに終わっているか、' +
                          '時間が経って無効になっています。\n' +
                          'もう一度最初からお願いしますね。'
                        : 'この選択は他の方が進めているものなので、' +
                          '操作できません。',
                    flags: MessageFlags.Ephemeral
                });
            } catch (error) {
                console.error(
                    '選択ボタン案内の送信に失敗しました:',
                    error
                );
            }
            return;
        }

        // 先に消して二重クリックを防ぐ
        pendingChoiceButtons.delete(token);

        let responded = false;
        const fakeMessage = {
            author: {
                id: interaction.user.id,
                bot: false,
                username: interaction.user.username,
                globalName: interaction.user.globalName
            },
            content: answer,
            channel: interaction.channel,
            guild: interaction.guild,
            member: interaction.member,
            attachments: { first: () => null, size: 0 },
            reply: async (payload) => {
                const normalized = typeof payload === 'string'
                    ? { content: payload, components: [] }
                    : {
                        ...payload,
                        components: payload.components || []
                    };
                if (!responded) {
                    responded = true;
                    return interaction.update(normalized);
                }
                return interaction.followUp(normalized);
            }
        };

        try {
            await handleMessage(fakeMessage);
            if (!responded) {
                await interaction.update({
                    content: '受け付けました。',
                    components: []
                });
            }
        } catch (error) {
            console.error('選択ボタンの処理に失敗しました:', error);
            try {
                if (!responded) {
                    await interaction.update({
                        content:
                            'ごめんなさい、処理に失敗しました……。' +
                            'もう一度試してくださいね。',
                        components: []
                    });
                }
            } catch (replyError) {
                console.error(replyError);
            }
        }
        return;
    }

    // 作品登録フローのボタン・プルダウン・入力フォーム
    // 操作できるのは登録を始めた本人だけ。
    if (interaction.customId.startsWith('reg_')) {
        const [, token, action] = interaction.customId.split('_');
        const registration = registrations.get(interaction.user.id);

        // どの操作が届いたかをターミナルに残す
        // （届いていないのか、届いて失敗したのかを切り分けるため）
        console.log(
            '登録フロー操作を受け付けました:',
            interaction.customId.endsWith('_type_original')
                ? 'type_original'
                : interaction.customId.endsWith('_type_fanart')
                    ? 'type_fanart'
                    : action
        );

        if (!registration || registration.token !== token) {
            // 他の人の登録フロー、または終了済みのフロー
            const someoneElses = [...registrations.values()]
                .some(item => item.token === token);

            try {
                await interaction.reply({
                    content: someoneElses
                        ? 'この登録は他の方が進めているものなので、' +
                          '操作できません。\n' +
                          'ご自分の作品は「しの、メニュー」の' +
                          '「🎨 作品を登録」からどうぞ。'
                        : 'この作品登録はすでに終了しているようです。\n' +
                          'もう一度「しの、登録して」から' +
                          '始めてくださいね。',
                    flags: MessageFlags.Ephemeral
                });
            } catch (error) {
                console.error(
                    '登録フロー終了案内の送信に失敗しました:',
                    error
                );
            }
            return;
        }

        touchRegistration(registration);
        registration.channel = interaction.channel || registration.channel;

        try {
            // キャンセル（どの画面からでも）
            if (action === 'cancel') {
                cancelRegistration(interaction.user.id);

                await interaction.update({
                    content:
                        '作品登録をキャンセルしました。\n' +
                        'また登録したくなったら「しの、登録して」と' +
                        '声をかけてくださいね。',
                    components: [],
                    files: []
                });
                return;
            }

            // 最初からやり直す
            if (action === 'restart') {
                const restarted = startRegistration(
                    interaction.user.id,
                    interaction.channel
                );

                await interaction.update({
                    ...registrationImagePrompt(restarted),
                    files: []
                });
                return;
            }

            // 種別選択：オリジナルはそのままタイトル入力へ
            // （キャラクターは元ネタに紐付くため、オリジナルでは
            //  選択を出さない。あとから追加コマンドで付けられる）
            if (interaction.customId.endsWith('_type_original')) {
                registration.type = 'original';
                registration.relatedWorkId = null;
                registration.relatedWorkName = null;
                registration.pendingRelatedWorkName = null;
                registration.characterIds = [];
                registration.characterNames = [];
                registration.pendingCharacterName = null;
                registration.stage = 'title';

                await interaction.showModal(
                    registrationTitleModal(registration)
                );
                return;
            }

            if (interaction.customId.endsWith('_type_fanart')) {
                registration.type = 'fanart';
                registration.stage = 'relatedWork';

                await interaction.update(
                    await registrationRelatedWorkPrompt(registration)
                );
                return;
            }

            // 元ネタ選択
            if (action === 'related') {
                const selected = interaction.values[0];

                if (selected === 'skip') {
                    registration.relatedWorkId = null;
                    registration.relatedWorkName = null;
                    registration.pendingRelatedWorkName = null;
                    registration.characterIds = [];
                    registration.characterNames = [];
                    registration.pendingCharacterName = null;
                    registration.stage = 'title';

                    await interaction.showModal(
                        registrationTitleModal(registration)
                    );
                    return;
                }

                if (selected === 'new') {
                    registration.stage = 'newRelatedWork';

                    await interaction.update({
                        content:
                            '新しい元ネタですね。\n' +
                            '元ネタの名前をチャットで送ってください。',
                        components: [regCancelRow(registration)]
                    });
                    return;
                }

                const relatedWork = await getRelatedWorkById(selected);

                if (!relatedWork) {
                    await interaction.reply({
                        content:
                            '元ネタが見つかりませんでした……。' +
                            'もう一度選んでくださいね。',
                        flags: MessageFlags.Ephemeral
                    });
                    return;
                }

                registration.relatedWorkId = relatedWork.id;
                registration.relatedWorkName = relatedWork.name;
                registration.pendingRelatedWorkName = null;
                registration.stage = 'characters';

                await interaction.update(
                    await registrationCharacterPrompt(registration)
                );
                return;
            }

            // キャラクター選択（複数選択）
            if (action === 'characters') {
                const values = interaction.values || [];
                const wantsNew = values.includes('new');
                const selectedIds = values.filter(
                    value => value !== 'skip' && value !== 'new'
                );

                const characters = await loadCharacters();
                const selectedCharacters = selectedIds
                    .map(id => characters.find(item => item.id === id))
                    .filter(item => item);

                registration.characterIds =
                    selectedCharacters.map(item => item.id);
                registration.characterNames =
                    selectedCharacters.map(item => item.name);

                if (wantsNew) {
                    registration.stage = 'newCharacter';

                    await interaction.update({
                        content:
                            '新しいキャラクターですね。\n' +
                            'キャラクターの名前をチャットで' +
                            '送ってください。',
                        components: [regCancelRow(registration)]
                    });
                    return;
                }

                registration.pendingCharacterName = null;
                registration.stage = 'title';

                await interaction.showModal(
                    registrationTitleModal(registration)
                );
                return;
            }

            // 同名キャラクター：既存を使う
            if (action === 'charuse') {
                if (registration.conflictCharacterId &&
                    !registration.characterIds
                        .includes(registration.conflictCharacterId)) {
                    registration.characterIds
                        .push(registration.conflictCharacterId);
                    registration.characterNames
                        .push(registration.conflictCharacterName);
                }

                registration.pendingCharacterName = null;
                registration.conflictCharacterId = null;
                registration.conflictCharacterName = null;
                registration.stage = 'title';

                await interaction.update(
                    registrationTitlePrompt(registration)
                );
                return;
            }

            // 同名キャラクター：別人として登録する
            if (action === 'charforce') {
                registration.pendingCharacterForce = true;
                registration.conflictCharacterId = null;
                registration.conflictCharacterName = null;
                registration.stage = 'title';

                await interaction.update(
                    registrationTitlePrompt(registration)
                );
                return;
            }

            // 同名キャラクター：名前を入力し直す
            if (action === 'charretry') {
                registration.pendingCharacterName = null;
                registration.conflictCharacterId = null;
                registration.conflictCharacterName = null;
                registration.stage = 'newCharacter';

                await interaction.update({
                    content:
                        '分かりました。\n' +
                        'キャラクターの名前をもう一度' +
                        'チャットで送ってください。',
                    components: [regCancelRow(registration)]
                });
                return;
            }

            // タイトル・紹介文フォームを開く
            if (action === 'opentitle') {
                await interaction.showModal(
                    registrationTitleModal(registration)
                );
                return;
            }

            // タイトル・紹介文フォームの送信
            if (action === 'titlemodal') {
                const title = interaction.fields
                    .getTextInputValue('title').trim();
                const description = interaction.fields
                    .getTextInputValue('description').trim();

                // Discordへの最初の応答は3秒以内が必要なため、
                // 作者一覧の読み込み（ファイルI/O）より先に
                // deferで応答しておく。以前は読み込み後に
                // updateしていたため、応答が遅れたり失敗したりすると
                // 「問題が発生しました」だけが表示され、しかも
                // 内側のcatchがエラーを握りつぶしてログにも残らなかった。
                const fromMessage =
                    typeof interaction.isFromMessage === 'function'
                        ? interaction.isFromMessage()
                        : Boolean(interaction.message);

                if (fromMessage) {
                    await interaction.deferUpdate();
                } else {
                    await interaction.deferReply({
                        flags: MessageFlags.Ephemeral
                    });
                }

                if (!title || title.length > 100 ||
                    description.length > 1000) {
                    registration.stage = 'title';

                    await interaction.editReply({
                        content:
                            'タイトルは1文字以上100文字以内、' +
                            '紹介文は1000文字以内でお願いしますね。\n' +
                            '下のボタンからもう一度入力できますよ。',
                        components:
                            registrationTitlePrompt(registration)
                                .components
                    });
                    return;
                }

                registration.title = title;
                registration.titleCandidate = null;
                registration.description = description;
                registration.stage = 'author';

                try {
                    await interaction.editReply(
                        await registrationAuthorPrompt(registration)
                    );
                } catch (error) {
                    console.error(
                        '作者選択画面の表示に失敗しました:',
                        error
                    );
                    if (error.rawError) {
                        console.error(
                            JSON.stringify(error.rawError, null, 2)
                        );
                    }

                    registration.stage = 'title';

                    await interaction.editReply({
                        content:
                            '作者選択画面の表示に失敗しました……。\n' +
                            '下のボタンからもう一度試してくださいね。',
                        components:
                            registrationTitlePrompt(registration)
                                .components
                    });
                }

                return;
            }

            // タグ選択（複数選択）
            if (action === 'tags') {
                const values = interaction.values || [];
                const wantsNew = values.includes('new');
                const selectedIds = values.filter(
                    value => value !== 'skip' && value !== 'new'
                );

                const tags = await loadTags();
                const selectedTags = selectedIds
                    .map(id => tags.find(item => item.id === id))
                    .filter(item => item);

                registration.tagIds =
                    selectedTags.map(item => item.id);
                registration.tagNames =
                    selectedTags.map(item => item.name);

                if (wantsNew) {
                    registration.stage = 'newTag';

                    await interaction.update({
                        content:
                            '新しいタグですね。\n' +
                            'タグの名前をチャットで送ってください。',
                        components: [regCancelRow(registration)]
                    });
                    return;
                }

                registration.pendingTagName = null;
                registration.stage = 'confirm';

                await interaction.update(
                    registrationConfirmPrompt(registration)
                );
                return;
            }

            // 似たタグがあっても新しいタグとして登録する
            if (action === 'tagnewok') {
                registration.stage = 'confirm';

                await interaction.update(
                    registrationConfirmPrompt(registration)
                );
                return;
            }

            // タグ選択に戻る
            if (action === 'tagnewback') {
                registration.pendingTagName = null;
                registration.stage = 'tags';

                await interaction.update(
                    await registrationTagPrompt(registration)
                );
                return;
            }

            // 確認画面：登録する（ここで初めて保存）
            if (action === 'confirm') {
                await interaction.deferUpdate();

                try {
                    const result = await finalizeRegistration(
                        registration,
                        interaction.user
                    );

                    cancelRegistration(interaction.user.id);

                    await interaction.editReply({
                        content: registrationCompletionText(
                            registration,
                            result
                        ),
                        components: []
                    });

                    console.log(
                        `作品を登録しました：${result.artwork.title}`
                    );
                } catch (error) {
                    console.error(error);

                    await interaction.editReply({
                        content:
                            error.message === 'character-conflict'
                                ? '同じ名前のキャラクターが既にいるため、' +
                                  '登録を完了できませんでした……。\n' +
                                  '「最初からやり直す」で、キャラクター' +
                                  '選択から既存のキャラクターを選んで' +
                                  'くださいね。'
                                : '作品情報の保存に失敗しました……。\n' +
                                  'もう一度「登録する」を押すか、' +
                                  'キャンセルしてくださいね。',
                        components: [
                            new ActionRowBuilder().addComponents(
                                regButton(
                                    registration,
                                    'confirm',
                                    '✅ 登録する',
                                    ButtonStyle.Primary
                                ),
                                regButton(
                                    registration,
                                    'restart',
                                    '最初からやり直す',
                                    ButtonStyle.Secondary
                                ),
                                regButton(
                                    registration,
                                    'cancel',
                                    'キャンセル',
                                    ButtonStyle.Secondary
                                )
                            )
                        ]
                    });
                }

                return;
            }
        } catch (error) {
            console.error(
                '登録フローの操作でエラーが発生しました:',
                error
            );
            if (error.rawError) {
                console.error(
                    JSON.stringify(error.rawError, null, 2)
                );
            }

            try {
                const errorMessage = {
                    content:
                        '登録の途中で問題が起きました……。\n' +
                        'もう一度試すか、キャンセルしてくださいね。',
                    flags: MessageFlags.Ephemeral
                };

                // すでに応答済み（defer含む）の場合は
                // replyすると二重応答で失敗するためfollowUpを使う
                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp(errorMessage);
                } else {
                    await interaction.reply(errorMessage);
                }
            } catch (replyError) {
                console.error(
                    '登録フローのエラー案内の送信にも失敗しました:',
                    replyError
                );
            }

            return;
        }

        // どの操作にも当てはまらなかった場合も無反応にしない
        console.error(
            '登録フローの不明な操作を受け付けました:',
            action
        );

        try {
            await interaction.reply({
                content:
                    'その操作はうまく受け付けられませんでした……。\n' +
                    'もう一度試すか、キャンセルしてくださいね。',
                flags: MessageFlags.Ephemeral
            });
        } catch (error) {
            console.error(
                '登録フローの不明な操作への返信に失敗しました:',
                error
            );
        }

        return;
    }

    // 作品詳細からの操作ボタン・プルダウン・入力フォーム
    // （直感的UI改善・第4段階）
    // ボタンには作品IDが入っているため、古い詳細メッセージからでも
    // 作品を特定できる。押せるのはグループ全員で、お気に入りは
    // 押した人自身のものとして切り替わる。
    if (interaction.customId.startsWith('art_')) {
        const rest = interaction.customId.slice('art_'.length);
        const separatorIndex = rest.indexOf('_');
        const action = separatorIndex === -1
            ? rest
            : rest.slice(0, separatorIndex);
        const targetId = separatorIndex === -1
            ? ''
            : rest.slice(separatorIndex + 1);
        const userId = interaction.user.id;

        const replyEphemeral = async (payload) => {
            const normalized = typeof payload === 'string'
                ? { content: payload }
                : payload;

            if (interaction.deferred || interaction.replied) {
                return interaction.followUp({
                    ...normalized,
                    flags: MessageFlags.Ephemeral
                });
            }

            return interaction.reply({
                ...normalized,
                flags: MessageFlags.Ephemeral
            });
        };

        try {
            // 作品一覧プルダウンから詳細へ
            if (action === 'listselect') {
                const artworkId = (interaction.values || [])[0];
                const artworks = await loadArtworks();
                const artwork = artworks.find(
                    item => item.id === artworkId
                );

                if (!artwork) {
                    await replyEphemeral(
                        'その作品は見つかりませんでした……。' +
                        '削除されているかもしれません。'
                    );
                    return;
                }

                await interaction.reply({
                    ...(await buildArtworkDetailPayload(
                        artwork,
                        artworks,
                        userId
                    )),
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            // もう一度ランダム表示（新しいメッセージで出す）
            if (action === 'random') {
                const payload =
                    await buildRandomArtworkPayload(userId);

                if (!payload) {
                    await replyEphemeral(
                        'まだ作品が登録されていません。'
                    );
                    return;
                }

                await interaction.reply(payload);
                return;
            }

            // 似たタグの確認（新しいタグとして登録する／やめる）
            if (action === 'tagok' || action === 'tagcancel') {
                const pending = pendingArtworkNewTags.get(targetId);

                if (!pending ||
                    pending.expiresAt < Date.now() ||
                    pending.userId !== userId) {
                    pendingArtworkNewTags.delete(targetId);
                    await replyEphemeral(
                        'この確認はすでに終わっているか、' +
                        '時間が経って無効になっています。\n' +
                        'もう一度作品詳細の「🏷️ タグを追加」から' +
                        'お願いしますね。'
                    );
                    return;
                }

                pendingArtworkNewTags.delete(targetId);
                await interaction.deferUpdate();

                if (action === 'tagcancel') {
                    await interaction.editReply({
                        content:
                            '新しいタグの登録をキャンセルしました。',
                        components: []
                    });
                    return;
                }

                const artworks = await loadArtworks();
                const artwork = artworks.find(
                    item => item.id === pending.artworkId
                );

                if (!artwork) {
                    await interaction.editReply({
                        content:
                            'その作品は見つかりませんでした……。' +
                            '削除されているかもしれません。',
                        components: []
                    });
                    return;
                }

                const created = await createTag(pending.tagName);
                const tag = created.created
                    ? created.tag
                    : created.matches[0];
                const result =
                    await addTagToArtwork(artwork.id, tag.id);

                await interaction.editReply({
                    content: result.added
                        ? '作品にタグを追加しました。\n\n' +
                          `🎨 作品：${artwork.title}\n` +
                          `🏷️ 追加したタグ：${tag.name}`
                        : `作品「${artwork.title}」には、既にタグ` +
                          `「${tag.name}」が付いています。`,
                    components: [artworkDetailReturnRow(artwork)]
                });
                return;
            }

            // ここから先は作品IDが対象
            const artworks = await loadArtworks();
            const artwork = artworks.find(
                item => item.id === targetId
            );

            if (!artwork) {
                await replyEphemeral(
                    'その作品は見つかりませんでした……。' +
                    '削除されているかもしれません。'
                );
                return;
            }

            // 操作結果から詳細を表示する
            if (action === 'detail') {
                await interaction.reply({
                    ...(await buildArtworkDetailPayload(
                        artwork,
                        artworks,
                        userId
                    )),
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            // お気に入りの追加／解除（押した人基準）
            if (action === 'fav') {
                await interaction.deferUpdate();

                const favorites = await loadFavorites();
                const favoriteIndex = favorites.findIndex(item =>
                    item.userId === userId &&
                    item.artworkId === artwork.id
                );
                let added;

                if (favoriteIndex === -1) {
                    favorites.push({
                        userId: userId,
                        artworkId: artwork.id
                    });
                    added = true;
                } else {
                    favorites.splice(favoriteIndex, 1);
                    added = false;
                }

                await saveFavorites(favorites);

                // 詳細表示を更新してボタンの状態を切り替える
                // （画像添付はそのまま残すため files は付けない）
                const freshArtworks = await loadArtworks();
                const freshArtwork = freshArtworks.find(
                    item => item.id === artwork.id
                ) || artwork;

                await interaction.editReply(
                    await buildArtworkDetailPayload(
                        freshArtwork,
                        freshArtworks,
                        userId,
                        { includeFiles: false }
                    )
                );

                await interaction.followUp({
                    content: added
                        ? `「${artwork.title}」を` +
                          pickShinoLine(SHINO_FAVORITE_ADDED)
                        : `「${artwork.title}」を` +
                          'お気に入りから外しました。',
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            // タグ追加のプルダウンを出す（押した本人にだけ表示）
            if (action === 'tags') {
                await interaction.deferReply({
                    flags: MessageFlags.Ephemeral
                });
                await interaction.editReply(
                    await artworkTagSelectPayload(artwork)
                );
                return;
            }

            // キャラクター追加のプルダウンを出す
            if (action === 'chars') {
                await interaction.deferReply({
                    flags: MessageFlags.Ephemeral
                });
                await interaction.editReply(
                    await artworkCharacterSelectPayload(artwork)
                );
                return;
            }

            // 紹介文編集フォームを開く
            if (action === 'desc') {
                await interaction.showModal(
                    artworkDescriptionModal(artwork)
                );
                return;
            }

            // コメント投稿フォームを開く
            if (action === 'comment') {
                await interaction.showModal(
                    artworkCommentModal(artwork)
                );
                return;
            }

            // プルダウン画面のキャンセル
            if (action === 'cancelprompt') {
                await interaction.update({
                    content: 'キャンセルしました。',
                    components: []
                });
                return;
            }

            // タグ選択の送信
            if (action === 'tagsel') {
                const values = interaction.values || [];
                const wantsNew = values.includes('new');
                const selectedIds = values.filter(
                    value => value !== 'new'
                );

                const addedNames = [];
                const alreadyNames = [];

                for (const tagId of selectedIds) {
                    try {
                        const result = await addTagToArtwork(
                            artwork.id,
                            tagId
                        );

                        if (result.added) {
                            addedNames.push(result.tag.name);
                        } else {
                            alreadyNames.push(result.tag.name);
                        }
                    } catch (error) {
                        console.error(error);
                    }
                }

                if (wantsNew) {
                    // 既存タグの結果は、新しいタグの入力後に
                    // まとめて伝える
                    pendingArtworkTagResults.set(
                        `${userId}_${artwork.id}`,
                        {
                            addedNames: addedNames,
                            alreadyNames: alreadyNames,
                            expiresAt: Date.now() +
                                15 * 60 * 1000
                        }
                    );

                    await interaction.showModal(
                        artworkNewTagModal(artwork)
                    );
                    return;
                }

                await interaction.deferUpdate();

                const lines = [];

                if (addedNames.length > 0) {
                    lines.push(
                        '作品にタグを追加しました。\n\n' +
                        `🎨 作品：${artwork.title}\n` +
                        `🏷️ 追加したタグ：${addedNames.join('、')}`
                    );
                }

                if (alreadyNames.length > 0) {
                    lines.push(
                        `作品「${artwork.title}」には、既にタグ` +
                        `「${alreadyNames.join('、')}」が` +
                        '付いています。'
                    );
                }

                await interaction.editReply({
                    content: lines.join('\n\n') ||
                        'タグは追加されませんでした。',
                    components: [artworkDetailReturnRow(artwork)]
                });
                return;
            }

            // キャラクター選択の送信
            if (action === 'charsel') {
                const values = interaction.values || [];

                await interaction.deferUpdate();

                const addedNames = [];
                const alreadyNames = [];

                for (const characterId of values) {
                    try {
                        const result =
                            await addCharacterToArtwork(
                                artwork.id,
                                characterId
                            );

                        if (result.added) {
                            addedNames.push(
                                result.character.name
                            );
                        } else {
                            alreadyNames.push(
                                result.character.name
                            );
                        }
                    } catch (error) {
                        console.error(error);
                    }
                }

                const lines = [];

                if (addedNames.length > 0) {
                    lines.push(
                        '作品にキャラクターを追加しました。\n\n' +
                        `🎨 作品：${artwork.title}\n` +
                        `👤 キャラクター：${addedNames.join('、')}`
                    );
                }

                if (alreadyNames.length > 0) {
                    lines.push(
                        `作品「${artwork.title}」には、既に` +
                        `キャラクター「${alreadyNames.join('、')}」` +
                        'が関連付けられています。'
                    );
                }

                await interaction.editReply({
                    content: lines.join('\n\n') ||
                        'キャラクターは追加されませんでした。',
                    components: [artworkDetailReturnRow(artwork)]
                });
                return;
            }

            // 紹介文編集フォームの送信
            if (action === 'descmodal') {
                const description = interaction.fields
                    .getTextInputValue('description').trim();

                const fromMessage =
                    typeof interaction.isFromMessage === 'function'
                        ? interaction.isFromMessage()
                        : Boolean(interaction.message);

                if (fromMessage) {
                    await interaction.deferUpdate();
                } else {
                    await interaction.deferReply({
                        flags: MessageFlags.Ephemeral
                    });
                }

                if (!description || description.length > 1000) {
                    await replyEphemeral(
                        '紹介文は1文字以上、1000文字以内で' +
                        'お願いしますね。'
                    );
                    return;
                }

                const freshArtworks = await loadArtworks();
                const freshArtwork = freshArtworks.find(
                    item => item.id === artwork.id
                );

                if (!freshArtwork) {
                    await replyEphemeral(
                        'その作品は見つかりませんでした……。' +
                        '削除されているかもしれません。'
                    );
                    return;
                }

                freshArtwork.description = description;

                await saveJsonFile(DATA_FILE, freshArtworks);

                if (fromMessage) {
                    await interaction.editReply(
                        await buildArtworkDetailPayload(
                            freshArtwork,
                            freshArtworks,
                            userId,
                            { includeFiles: false }
                        )
                    );
                }

                await interaction.followUp({
                    content:
                        '紹介文を更新しました。\n\n' +
                        `**作品：** ${freshArtwork.title}\n` +
                        `**紹介文：** ${description}`,
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            // コメント投稿フォームの送信
            if (action === 'commentmodal') {
                const commentText = interaction.fields
                    .getTextInputValue('comment').trim();

                const fromMessage =
                    typeof interaction.isFromMessage === 'function'
                        ? interaction.isFromMessage()
                        : Boolean(interaction.message);

                if (fromMessage) {
                    await interaction.deferUpdate();
                } else {
                    await interaction.deferReply({
                        flags: MessageFlags.Ephemeral
                    });
                }

                if (!commentText || commentText.length > 1000) {
                    await replyEphemeral(
                        'コメントは1文字以上、1000文字以内で' +
                        'お願いしますね。'
                    );
                    return;
                }

                const comments = await loadComments();

                comments.push({
                    id: randomUUID(),
                    artworkId: artwork.id,
                    userId: userId,
                    userName:
                        interaction.member?.displayName ||
                        interaction.user.globalName ||
                        interaction.user.username,
                    comment: commentText,
                    createdAt: new Date().toISOString()
                });

                await saveComments(comments);

                if (fromMessage) {
                    const freshArtworks = await loadArtworks();
                    const freshArtwork = freshArtworks.find(
                        item => item.id === artwork.id
                    ) || artwork;

                    await interaction.editReply(
                        await buildArtworkDetailPayload(
                            freshArtwork,
                            freshArtworks,
                            userId,
                            { includeFiles: false }
                        )
                    );
                }

                await interaction.followUp({
                    content:
                        '💬 **コメントを保存しました。**\n\n' +
                        `作品：${artwork.title}\n` +
                        `コメント：${commentText}`,
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            // 新しいタグ名フォームの送信
            if (action === 'newtagmodal') {
                const tagName = interaction.fields
                    .getTextInputValue('tagname').trim();

                await interaction.deferUpdate();

                const pendingKey = `${userId}_${artwork.id}`;
                const pendingResult =
                    pendingArtworkTagResults.get(pendingKey);
                pendingArtworkTagResults.delete(pendingKey);

                const prefixLines = [];

                if (pendingResult &&
                    pendingResult.expiresAt >= Date.now()) {
                    if (pendingResult.addedNames.length > 0) {
                        prefixLines.push(
                            '🏷️ 追加したタグ：' +
                            pendingResult.addedNames.join('、')
                        );
                    }

                    if (pendingResult.alreadyNames.length > 0) {
                        prefixLines.push(
                            '既に付いていたタグ：' +
                            pendingResult.alreadyNames.join('、')
                        );
                    }
                }

                const prefix = prefixLines.length > 0
                    ? prefixLines.join('\n') + '\n\n'
                    : '';

                if (!tagName || tagName.length > 100) {
                    await interaction.editReply({
                        content: prefix +
                            'タグの名前は1文字以上、100文字以内で' +
                            'お願いしますね。',
                        components: [
                            artworkDetailReturnRow(artwork)
                        ]
                    });
                    return;
                }

                // 既存タグと一致する場合はそのタグを追加する
                const matches = await findTags(tagName);

                if (matches.length > 0) {
                    const result = await addTagToArtwork(
                        artwork.id,
                        matches[0].id
                    );

                    await interaction.editReply({
                        content: prefix + (result.added
                            ? '作品にタグを追加しました。\n\n' +
                              `🎨 作品：${artwork.title}\n` +
                              `🏷️ 追加したタグ：${matches[0].name}`
                            : `作品「${artwork.title}」には、既に` +
                              `タグ「${matches[0].name}」が` +
                              '付いています。'),
                        components: [
                            artworkDetailReturnRow(artwork)
                        ]
                    });
                    return;
                }

                // 似たタグがある場合は確認してから登録する
                const similarTags =
                    await findSimilarTags(tagName);

                if (similarTags.length > 0) {
                    const token =
                        randomUUID().replace(/-/g, '');

                    pendingArtworkNewTags.set(token, {
                        userId: userId,
                        artworkId: artwork.id,
                        tagName: tagName,
                        expiresAt: Date.now() + 15 * 60 * 1000
                    });

                    await interaction.editReply({
                        content: prefix +
                            '似たタグが見つかりました。\n\n' +
                            similarTags.slice(0, 5)
                                .map(tag => `・${tag.name}`)
                                .join('\n') +
                            `\n\n「${tagName}」を新しいタグとして` +
                            '登録して、作品に追加しますか？',
                        components: [
                            new ActionRowBuilder().addComponents(
                                new ButtonBuilder()
                                    .setCustomId(
                                        `art_tagok_${token}`
                                    )
                                    .setLabel('🏷️ 登録する')
                                    .setStyle(ButtonStyle.Success),
                                new ButtonBuilder()
                                    .setCustomId(
                                        `art_tagcancel_${token}`
                                    )
                                    .setLabel('キャンセル')
                                    .setStyle(
                                        ButtonStyle.Secondary
                                    )
                            )
                        ]
                    });
                    return;
                }

                const created = await createTag(tagName);
                const tag = created.created
                    ? created.tag
                    : created.matches[0];
                const result =
                    await addTagToArtwork(artwork.id, tag.id);

                await interaction.editReply({
                    content: prefix + (result.added
                        ? '新しいタグを登録して、作品に追加しました。\n\n' +
                          `🎨 作品：${artwork.title}\n` +
                          `🏷️ 追加したタグ：${tag.name}`
                        : `作品「${artwork.title}」には、既にタグ` +
                          `「${tag.name}」が付いています。`),
                    components: [artworkDetailReturnRow(artwork)]
                });
                return;
            }

            await replyEphemeral(
                'その操作はうまく受け付けられませんでした……。\n' +
                'もう一度試してくださいね。'
            );
        } catch (error) {
            console.error(
                '作品詳細ボタンの処理でエラーが発生しました:',
                error
            );
            if (error.rawError) {
                console.error(
                    JSON.stringify(error.rawError, null, 2)
                );
            }

            try {
                await replyEphemeral(
                    '処理の途中で問題が起きました……。\n' +
                    'もう一度試してくださいね。'
                );
            } catch (replyError) {
                console.error(
                    '作品詳細ボタンのエラー案内の送信にも' +
                    '失敗しました:',
                    replyError
                );
            }
        }

        return;
    }


    // メニューのカテゴリボタン（直感的UI改善・第1段階）
    // 押した本人にだけ見える形で案内し、登録も押した本人のものとして開始する。
    // そのため、他の人が出したメニューのボタンを押しても使える。
    if (
        interaction.isButton() &&
        interaction.customId.startsWith('menu_')
    ) {
        const category = interaction.customId.slice('menu_'.length);

        // 作品登録は新しい登録フローを開始する
        if (category === 'register') {
            const registration = startRegistration(
                interaction.user.id,
                interaction.channel
            );

            await interaction.reply({
                ...registrationImagePrompt(registration),
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        // タグ／キャラクター・元ネタは管理メニューを開く
        // （直感的UI改善・第5段階）
        if (category === 'tags' || category === 'characters') {
            await interaction.reply({
                ...(category === 'tags'
                    ? await mgmtTagPanel()
                    : await mgmtCharacterPanel()),
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        const helpText = MENU_CATEGORY_HELP[category];

        if (helpText) {
            await interaction.reply({
                content: helpText,
                components: createMenuButtons(),
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        return;
    }

    // セレクトメニュー以外は無視
    if (!interaction.isStringSelectMenu()) return;

    // 作者選択メニュー以外は無視
    if (!interaction.customId.startsWith('author_select_')) return;

    // 作者選択は登録を始めた本人のみ操作できる
    const authorSelectParts =
        interaction.customId.slice('author_select_'.length).split('_');
    const ownerId = authorSelectParts[0];
    const ownerToken = authorSelectParts[1];

    if (interaction.user.id !== ownerId) {
        await interaction.reply({
            content:
                'この登録は他の方が進めているものなので、' +
                '操作できません。',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    const userId = interaction.user.id;
    const registration = registrations.get(userId);

    if (!registration || registration.stage !== 'author' ||
        (ownerToken && registration.token !== ownerToken)) {
        await interaction.reply({
            content: 'この作品登録はすでに終了しているようです。',
            flags: MessageFlags.Ephemeral
        });
        return;
    }

    touchRegistration(registration);

    // Discordに先に応答してタイムアウトを防ぐ
    await interaction.deferUpdate();

    const selected = interaction.values[0];

    // 自分を作者に選択
    if (selected === 'self') {
        registration.author =
            interaction.user.globalName || interaction.user.username;
    }

    // 登録済みの作者を選択
    else if (selected.startsWith('author_')) {
        const index = Number(selected.replace('author_', ''));
        registration.author = registration.authorOptions[index];

        if (!registration.author) {
            await interaction.editReply({
                content:
                    '作者情報を取得できませんでした。' +
                    'もう一度登録してください。',
                components: []
            });
            return;
        }
    }

    // 新しい作者を選択
    else if (selected === 'new') {
        registration.stage = 'authorName';

        await interaction.editReply({
            content:
                '新しい作者名をチャットで入力してください。',
            components: [regCancelRow(registration)]
        });

        return;
    }

    // 作者を確定できない選択
    else {
        await interaction.editReply({
            content: '選択内容を認識できませんでした。',
            components: []
        });
        return;
    }

    // 作者が決まったらタグ選択へ進む
    registration.stage = 'tags';

    try {
        await interaction.editReply(
            await registrationTagPrompt(registration)
        );
    } catch (error) {
        console.error(error);

        await interaction.editReply({
            content: 'タグ一覧の読み込みに失敗しました……。',
            components: [regCancelRow(registration)]
        });
    }
};

client.on('interactionCreate', (interaction) => {
    enqueueOperation(async () => {
        try {
            await handleInteraction(interaction);
        } catch (error) {
            console.error('ボタン・プルダウン処理でエラーが発生しました:', error);
            if (error && error.rawError) {
                console.error(JSON.stringify(error.rawError, null, 2));
            }
            const notice =
                'ごめんなさい、うまく処理できませんでした……。' +
                'もう一度試してみてくださいね。';
            try {
                if (interaction.deferred || interaction.replied) {
                    await interaction.followUp({
                        content: notice,
                        flags: MessageFlags.Ephemeral
                    });
                } else {
                    await interaction.reply({
                        content: notice,
                        flags: MessageFlags.Ephemeral
                    });
                }
            } catch {
                // 応答できない場合はログのみ
            }
        }
    });
});

// Discordにログイン
client.login(process.env.DISCORD_TOKEN);