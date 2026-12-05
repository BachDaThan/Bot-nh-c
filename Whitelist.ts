import { MessageFlags } from "discord.js";
import { I18N } from "../../structures/I18n";
import { Command, type Context, type Lavamusic } from "../../structures/index";
import logger from "../../structures/Logger";
import { EmbedLinks, ReadMessageHistory, SendMessages, ViewChannel } from "../../utils/Permissions";
import {
	addGuild,
	getWhitelist,
	isOwner,
	removeGuild,
	WHITELIST_COMMAND,
} from "../../utils/whitelist";

export default class Whitelist extends Command {
	constructor(client: Lavamusic) {
		super(client, {
			name: WHITELIST_COMMAND,
			description: {
				content: I18N.commands.whitelist.description,
				examples: [
					"whitelist add 123456789012345678",
					"whitelist remove 123456789012345678",
					"whitelist list",
				],
				usage: "whitelist <add|remove|list> [guild_id]",
			},
			category: "dev",
			aliases: ["wl"],
			cooldown: 3,
			args: true,
			vote: false,
			player: {
				voice: false,
				dj: false,
				active: false,
				djPerm: null,
			},
			permissions: {
				dev: true,
				client: [SendMessages, ReadMessageHistory, ViewChannel, EmbedLinks],
				user: [],
			},
			slashCommand: true,
			options: [
				{
					name: "add",
					description: I18N.commands.whitelist.options.add,
					type: 1,
					options: [
						{
							name: "guild_id",
							description: I18N.commands.whitelist.options.guild_id,
							type: 3,
							required: true,
						},
					],
				},
				{
					name: "remove",
					description: I18N.commands.whitelist.options.remove,
					type: 1,
					options: [
						{
							name: "guild_id",
							description: I18N.commands.whitelist.options.guild_id,
							type: 3,
							required: true,
						},
					],
				},
				{
					name: "list",
					description: I18N.commands.whitelist.options.list,
					type: 1,
				},
			],
		});
	}

	public async run(client: Lavamusic, ctx: Context, args: string[]): Promise<any> {
		// Chốt chặn thứ hai: chỉ chủ bot (OWNER_IDS) — kể cả khi OWNER_IDS chưa được khai báo.
		if (!ctx.author || !isOwner(ctx.author.id)) return;

		const m = I18N.commands.whitelist.messages;
		const reply = (description: string, color = client.color.main) =>
			ctx.sendMessage({
				embeds: [client.embed().setColor(color).setDescription(description)],
				// Phản hồi riêng tư (chỉ chủ bot thấy) khi dùng lệnh gạch chéo.
				...(ctx.isInteraction ? { flags: MessageFlags.Ephemeral } : {}),
			});

		let sub: string | undefined;
		let guildId: string | undefined;
		if (ctx.isInteraction) {
			sub = ctx.options.getSubCommand();
			guildId = String(ctx.options.get("guild_id", false)?.value ?? "").trim() || undefined;
		} else {
			sub = args[0]?.toLowerCase();
			guildId = args[1]?.trim();
		}

		try {
			switch (sub) {
				case "add": {
					if (!guildId) return reply(ctx.locale(m.invalid), client.color.red);
					const wasEnabled = getWhitelist().enabled;
					const result = await addGuild(guildId);
					if (result === "invalid") return reply(ctx.locale(m.invalid), client.color.red);
					if (result === "exists")
						return reply(ctx.locale(m.exists, { id: guildId }), client.color.yellow);
					const note = wasEnabled ? "" : `\n${ctx.locale(m.first_enabled)}`;
					return reply(`${ctx.locale(m.added, { id: guildId })}${note}`, client.color.green);
				}

				case "remove": {
					if (!guildId) return reply(ctx.locale(m.invalid), client.color.red);
					const result = await removeGuild(guildId);
					if (result === "invalid") return reply(ctx.locale(m.invalid), client.color.red);
					if (result === "missing")
						return reply(ctx.locale(m.missing, { id: guildId }), client.color.yellow);
					const note = getWhitelist().ids.length === 0 ? `\n${ctx.locale(m.last_removed)}` : "";
					return reply(`${ctx.locale(m.removed, { id: guildId })}${note}`, client.color.green);
				}

				case "list": {
					const { enabled, ids } = getWhitelist();
					if (!enabled) return reply(ctx.locale(m.disabled), client.color.yellow);
					if (ids.length === 0) return reply(ctx.locale(m.empty), client.color.yellow);
					const lines = ids.map((id) => {
						const name = client.guilds.cache.get(id)?.name;
						return name ? `• \`${id}\` — ${name}` : `• \`${id}\``;
					});
					return ctx.sendMessage({
						embeds: [
							client
								.embed()
								.setColor(client.color.main)
								.setTitle(ctx.locale(m.list_title, { count: ids.length }))
								// Giới hạn mô tả embed của Discord là 4096 ký tự.
								.setDescription(lines.join("\n").slice(0, 4000)),
						],
						...(ctx.isInteraction ? { flags: MessageFlags.Ephemeral } : {}),
					});
				}

				default:
					return reply(ctx.locale(m.usage), client.color.red);
			}
		} catch (error) {
			logger.error("[WHITELIST] Không lưu được danh sách trắng:", error);
			return reply(
				ctx.locale(m.save_failed, {
					error: error instanceof Error ? error.message : String(error),
				}),
				client.color.red,
			);
		}
	}
}
