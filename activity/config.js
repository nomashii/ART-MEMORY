// ART MEMORY Activity 設定（公開してよい情報だけを書く）
// Discord Developer Portal の Application ID（Client ID）を入れてください。
// 空のまま、または ?mock=1 を付けるとモックデータで見た目確認できます。
window.ART_MEMORY_CONFIG = {
  discordClientId: "1582669791045488650",
  // Discord内ではURL Mappingsで /supabase → <project-ref>.supabase.co に向ける想定
  apiBase: "/.proxy/supabase/functions/v1/activity-api",
};
