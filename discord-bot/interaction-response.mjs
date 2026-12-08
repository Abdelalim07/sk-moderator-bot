export async function deferInteraction(interaction, ephemeralFlag) {
  if (interaction.deferred || interaction.replied) return false;
  await interaction.deferReply({ flags: ephemeralFlag });
  return true;
}

export function replyToInteraction(interaction, payload, ephemeralFlag) {
  const data = { ...payload };
  delete data.ephemeral;
  delete data.flags;
  if (interaction.deferred) return interaction.editReply(data);
  const response = { ...data, flags: ephemeralFlag };
  return interaction.replied ? interaction.followUp(response) : interaction.reply(response);
}
