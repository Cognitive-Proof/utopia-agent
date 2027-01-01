# Utopia Agent

An agent that people connect to their wallet. They ask it in a chat to do something on a website, it does the work, and the
site asks them, in their wallet, whatever only they can answer.

```
Open Wallet ──DIDComm── Utopia Agent ──A2A── LibreChat (the model)
     │                        │  └────MCP tools────┘
     │                        └──signed requests── a site, such as films.utopia-world.dev
     └────────────DIDComm: terms, credentials──────────────┘
```

1. On the page, somebody connects their wallet. The wallet asks whether the agent may act for them.
2. They write to it in the wallet: “Go to films.utopia-world.dev and reserve Two Left Skis for me.”
3. Before the agent visits a site for the first time, also only to read it, the wallet asks.
4. If the site wants agreement to its terms, or a credential, the agent passes the site's signed invitation on. The wallet checks
   it, connects to the site itself, and shows what the site asks.

## What the agent can't do

- **Agree, or show a credential.** Those answers are signed by the wallet and go straight to the site.
- **Bring somebody else's request.** The wallet refuses an invitation that the site didn't sign, that was given to another agent,
  or that is from a site the person didn't allow. It checks that before it contacts anybody.
- **Reach this computer's network.** The model names the addresses, so only public https sites are visited.

Each person's agent has a key of its own (`did:key`, RFC 9421 signatures as Web Bot Auth has them), so sites can't take one
person's agent for another's. The wallet decides what is allowed. This service keeps what the wallet said last, and a message that
comes twice counts once.

Anyone who can open the page can connect, and then uses the model. So it works for two people at a time, and takes 20 requests an
hour from each (`REQUESTS_AT_ONCE`, `REQUESTS_PER_HOUR`); whoever is over that is told to try later. All chats are kept in the
account of LibreChat that the key belongs to, which the page says. Never give this agent tools or files that aren't for everybody.
It listens on this computer only, until `HOST` says otherwise.

## Run it

Needs Node 22, MongoDB, LibreChat with its A2A server (the branch `feat/didcomm-bridge` of
[our fork](https://github.com/Cognitive-Proof/LibreChat) has been tried), and
[Open Wallet](https://github.com/Cognitive-Proof/didcomm-tauri-wallet), which knows `agent-approval/1.0`.

1. `npm install`, and copy `.env.example` to `.env`.
2. Add [librechat.example.yaml](librechat.example.yaml) to LibreChat's settings, and restart it.
3. In LibreChat, make an agent. Add the MCP server “Act on websites” to it as a whole (LibreChat can't list its
   tools beforehand, because they depend on the conversation), and write something like this in its instructions:
   > You act on websites for the person you talk to. Use your tools whenever a website is named. Do the whole task without asking
   > for permission in the chat: their wallet asks them whatever needs asking. Never say that something is done before the site has
   > said so. Keep what you write short and plain.
4. Put its id and an API key in `.env`, then `npm start` and open http://localhost:4040.

`data/tools-token` is made at the first start. LibreChat needs it before its tools work.

## The protocol

`https://utopia-world.dev/protocols/agent-approval/1.0`, over DIDComm v2, on the connection that the chat is on. See
[src/protocol.ts](src/protocol.ts). Every message says when it was made and when it expires, at most a day later.

## Tests

`npm test` needs MongoDB (`MONGODB_URI`, default `mongodb://127.0.0.1:27017`); LibreChat is a stand-in. `tests/peer.ts` starts this
service with the real store of [utopia-video-rental](https://github.com/Cognitive-Proof/utopia-video-rental), for the tests of Open
Wallet (`cargo test -p owt-holder --test utopia_agent`).

## License

Apache-2.0
