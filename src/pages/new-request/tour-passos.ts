import type { NomeTour, PassoTour } from '@/lib/tour'

// Passos do guia "Nova Solicitação" (um por etapa da tela).
// Foco no erro que a Rafaela apontou (comunicado 14/12): material medico da
// enfermagem e pedido a Farmacia Satelite, nao ao Almoxarifado Central.
export const PASSOS_PEDIDO: Record<NomeTour, PassoTour[]> = {
  pedido_tipo: [
    {
      titulo: 'Guia: como fazer seu pedido',
      texto: 'Vou mostrar onde clicar em cada etapa.<br><br><b>Material médico e medicamento da enfermagem são entregues pela Farmácia Satélite</b>, não pelo Almoxarifado Central.',
    },
    {
      element: '[data-tour="tipo-farmacia"]',
      titulo: '1. Clique em Farmácia',
      texto: 'Para <b>material médico</b> (luva, seringa, gaze, equipo, sonda...) e para <b>medicamento</b>, escolha sempre <b>Farmácia</b>.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="tipo-almox"]',
      titulo: 'Almoxarifado é outra coisa',
      texto: 'Use só para material de <b>escritório</b>, <b>limpeza</b> e equipamentos.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="proximo-tipo"]',
      titulo: '2. Clique em Próximo',
      texto: 'Depois de escolher, avance para a próxima etapa.',
      lado: 'top',
    },
  ],
  pedido_detalhes: [
    {
      element: '[data-tour="solicitante"]',
      titulo: 'Selecione aqui o setor que vai RECEBER',
      texto: 'É o <b>seu posto</b>, onde você está trabalhando (ex.: <b>Posto 1º Andar</b>). É para lá que o pedido vai ser entregue.<br><br>Aqui <b>não</b> é a Farmácia Satélite.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="solicitado"]',
      titulo: 'Selecione o setor que vai te ATENDER',
      texto: 'É quem separa e entrega o pedido: a <b>Farmácia Satélite</b>.<br><br>Material médico da enfermagem é atendido pela Farmácia Satélite, <b>não pelo Almoxarifado Central</b>.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="prioridade"]',
      titulo: 'Prioridade',
      texto: 'Marque a prioridade do pedido.',
      lado: 'top',
    },
    {
      element: '[data-tour="proximo-detalhes"]',
      titulo: 'Clique em Próximo',
      texto: 'Agora você vai escolher os itens.',
      lado: 'top',
    },
  ],
  pedido_itens: [
    {
      element: '[data-tour="busca-itens"]',
      titulo: 'Busque o item',
      texto: 'Digite o nome do item (ex.: <b>luva</b>, <b>seringa</b>) e clique nele na lista para adicionar. Depois informe a quantidade.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="confirmar-itens"]',
      titulo: 'Confirme os itens',
      texto: 'Quando terminar de adicionar todos os itens, clique em <b>Confirmar Seleção</b>.',
      lado: 'top',
    },
  ],
  pedido_revisao: [
    {
      element: '[data-tour="revisao-detalhes"]',
      titulo: 'Confira antes de enviar',
      texto: 'O <b>Setor Solicitado</b> deve ser a <b>Farmácia Satélite</b>. Se aparecer Almoxarifado, clique em editar e corrija.',
      lado: 'bottom',
    },
    {
      element: '[data-tour="enviar"]',
      titulo: 'Enviar',
      texto: 'Tudo certo? Clique em <b>Enviar Solicitação</b>. Pronto!',
      lado: 'top',
    },
  ],
}
