// The accounts behind the X brief, checked against X in December 2026: each exists and, apart from
// a few labs and people who post rarely but matter, had posted within the week.
// Readers add and remove accounts in the app; see editAccounts.
const list = (names: string) => names.trim().split(/\s+/)

export const accountGroups = {
  ai: list(`
    OpenAI OpenAIDevs thsottiaux sama gdb AnthropicAI claudeai ClaudeDevs trq212 bcherny alexalbert__
    GoogleDeepMind GeminiApp GoogleAIStudio officiallogank demishassabis MistralAI deepseek_ai Alibaba_Qwen
    Kimi_Moonshot NVIDIAAI karpathy simonw swyx emollick rasbt natolambert goodside fchollet jeremyphoward
    ArtificialAnlys EpochAIResearch METR_Evals arcprize testingcatalog kimmonismus scaling01 omarsar0`),
  tools: list(`
    github GithubProjects vercel rauchg nextjs reactjs tan_stack tannerlinsley shadcn theo jarredsumner
    mitchellh antirez steipete charliermarsh kepano obsdmd NotionHQ linear warpdotdev cloudflare supabase
    ollama hwchase17 Replit fal ComfyUI ProductHunt`),
  business: list(`
    levelsio marclou dannypostma tdinh_me arvidkahl tibo_maker thepatwalls starter_story gregisenberg lennysan
    patio11 shl paulg garrytan ycombinator a16z agazdecki yongfook thejustinwelsh AlexHormozi`),
  chinese: list(`
    dotey op7418 vista8 xiaohu oran_ge goocarlos Khazix0918 shao__meng lxfater AI_Jasonyu FinanceYF5 yihong0618
    waylybaye 9hills`),
}
