// 用这个文件试一下：把光标放在 send 上，连按两次 Ctrl+Shift+R。
// 试着把 body 拖到最前面、把 to 改名为 recipient，再点「应用修改」。

export interface MailOptions {
  subject: string;
  body: string;
  cc?: string[];
}

export function send(to: string, options: MailOptions, retries = 3): Promise<boolean> {
  const attempt = async (): Promise<boolean> => {
    for (let i = 0; i < retries; i++) {
      if (to.length === 0) return false;
    }
    return options.subject.length > 0;
  };
  return attempt();
}

export async function flush(queue: string[]) {
  const first = await send(queue[0], { subject: 'hi', body: 'there' });
  const second = await send(queue[1], { subject: 'yo', body: 'body' }, 1);
  return [first, second];
}

const arrow = (to: string, title: string) => send(to, { subject: title, body: '' });
