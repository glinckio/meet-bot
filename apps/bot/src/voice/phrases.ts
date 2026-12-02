/**
 * Fixed phrases the bot says often. Generated once through the disk cache, then free.
 * Keep them short: they play while the agent is still thinking.
 */
export function fixedPhrases(botName: string) {
  return {
    greeting: `Oi, pessoal, eu sou o ${botName}. Estou transcrevendo a reunião para poder ajudar. Se precisarem de mim, é só me chamar pelo nome.`,
    ack: 'Boa, deixa eu ver.',
    error: 'Tive um problema para consultar agora. Pode repetir a pergunta daqui a pouco?',
    farewell: 'Valeu, pessoal. Até a próxima.',
  } as const
}

export type PhraseKey = keyof ReturnType<typeof fixedPhrases>
